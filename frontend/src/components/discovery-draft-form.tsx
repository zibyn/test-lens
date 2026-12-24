import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useBlocker } from '@tanstack/react-router'
import { PlusIcon, Trash2Icon } from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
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
  ACTION_LABELS,
  FACT_TYPES,
  DraftSaveError,
  STEP_ROLES,
  emptyStep,
  newCheck,
  newDraft,
  normalizeDraft,
  useServerDraft,
  type CheckDraft,
  type DiscoveryDraft,
  type ExpectedMode,
  type FillValueMode,
  type InputFieldDraft,
  type LocatorMode,
  type OptionType,
  type RowDraft,
  type StepAction,
  type StepDraft,
  type ValueType,
  type WaitMode,
} from '@/lib/discovery-draft'
import {
  FACT_ID_PATTERN,
  ID_PATTERN,
  type Exploration,
  type ExplorationReview,
  type FactType,
  type SourceDraft,
  type SuiteDefinition,
} from '@/lib/exploration'
import { formatMs } from '@/lib/format'
import {
  usePendingPublish,
  type DraftPublishSubmission,
} from '@/lib/pending-publish'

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

const PRESS_MODIFIERS = new Set(['Control', 'Shift', 'Alt', 'Meta'])
const PRESS_KEYS = new Set([
  'Enter',
  'Tab',
  'Escape',
  'Backspace',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'Space',
  'PageUp',
  'PageDown',
  ...Array.from({ length: 12 }, (_, index) => `F${index + 1}`),
])

const MAX_OPTION_TEXT_LENGTH = 200

function validKeySequence(key: string): boolean {
  if (!key || key.length > 32 || /[\u0000-\u001f\u007f\s]/.test(key)) return false
  const parts = key.split('+')
  if (parts.length > 4) return false
  const main = parts[parts.length - 1]
  if (!PRESS_KEYS.has(main) && !/^[A-Za-z0-9]$/.test(main)) return false
  const modifiers = new Set<string>()
  for (const part of parts.slice(0, -1)) {
    if (!PRESS_MODIFIERS.has(part) || modifiers.has(part)) return false
    modifiers.add(part)
  }
  return true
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
    () =>
      initialDraft
        ? normalizeDraft(initialDraft.content as Partial<DiscoveryDraft>)
        : newDraft(exploration),
  )
  const [baseVersion, setBaseVersion] = useState(initialDraft?.base_version ?? 0)
  const skipBaseResolveRef = useRef(initialDraft !== null)
  const { suiteId, name, goal, caseId, caseName, binding, rows, sources, steps, checks } = draft
  const [discardOpen, setDiscardOpen] = useState(false)
  const [checkingVersion, setCheckingVersion] = useState(false)
  const [checkingBase, setCheckingBase] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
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

  function setRows(update: (rows: RowDraft[]) => RowDraft[]) {
    edit({ rows: update(rows) })
  }

  function setSources(update: (sources: SourceDraft[]) => SourceDraft[]) {
    edit({ sources: update(sources) })
  }

  function setChecks(update: (checks: CheckDraft[]) => CheckDraft[]) {
    edit({ checks: update(checks) })
  }

  function setSteps(update: (steps: StepDraft[]) => StepDraft[]) {
    edit({ steps: update(steps) })
  }

  function updateStep(index: number, patch: Partial<StepDraft>) {
    setSteps((prev) => prev.map((step, i) => (i === index ? { ...step, ...patch } : step)))
  }

  function addStep(action: Exclude<StepAction, ''>) {
    setSteps((prev) => {
      let count = prev.filter((step) => step.action === action).length + 1
      let id = count === 1 ? action : `${action}-${count}`
      while (prev.some((step) => step.id.trim() === id)) {
        count += 1
        id = `${action}-${count}`
      }
      return [...prev, { ...emptyStep(action), id }]
    })
  }

  async function discardDraft() {
    const draftId = serverDraft.draftId
    try {
      await serverDraft.discard()
      setFieldErrors({})
      setFormError(null)
      pendingDraftPublish.clear()
      onUnsavedChange(false)
      onDiscarded(draftId)
    } catch (error) {
      setFormError(formatApiError(error))
    }
  }

  const readSteps = steps.filter((step) => step.action === 'read')
  const factOptions =
    binding === 'steps'
      ? readSteps
          .filter((step) => ID_PATTERN.test(step.id.trim()))
          .map((step) => ({
            value: `facts.${step.id.trim()}.text`,
            label: `${step.id.trim()}.text`,
          }))
      : sources.flatMap((source) =>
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
    if (!name.trim()) errors.name = '请填写测试集名称'
    if (!goal.trim()) errors.goal = '请填写业务任务'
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
        errors.rows = `第 ${rowIndex + 1} 样例 ID 无效`
      } else if (seenRowIds.has(rowId)) {
        errors.rows = `重复的样例 ID：${rowId}`
      }
      seenRowIds.add(rowId)
      if (binding !== 'steps' && row.fields.length === 0) {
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
    const rowKeys = Array.from(
      new Set(rows.flatMap((row) => row.fields.map((field) => field.key.trim()).filter(Boolean))),
    )

    if (binding === 'steps') {
      if (steps.length === 0) errors.steps = '至少需要一个浏览器步骤'
      const builtSteps: components['schemas']['Step'][] = []
      const seenStepIds = new Set<string>()
      const readStepIds = new Set<string>()
      let seenOpen = false
      steps.forEach((step, index) => {
        const label = `第 ${index + 1} 步`
        const stepId = step.id.trim()
        if (!stepId) errors.steps = `${label}缺少步骤 ID`
        else if (!ID_PATTERN.test(stepId)) errors.steps = `${label}步骤 ID 格式无效`
        else if (seenStepIds.has(stepId)) errors.steps = `重复的步骤 ID：${stepId}`
        seenStepIds.add(stepId)
        if (!step.action) {
          errors.steps = `${label}缺少动作类型`
          return
        }
        if (index === 0 && step.action !== 'open') {
          errors.steps = `${label}必须先打开站内路径`
        }
        if (step.action === 'open') {
          const path = step.path.trim()
          if (!path) {
            errors.steps = `${label}缺少站内打开路径`
          } else if (
            !path.startsWith('/') ||
            path.startsWith('//') ||
            path.includes('\\') ||
            path.includes('://') ||
            /[\u0000-\u001f\u007f]/.test(path) ||
            path.length > 2048
          ) {
            errors.steps = `${label}只允许站内路径，禁止任意网址`
          }
          seenOpen = true
          builtSteps.push({
            id: stepId,
            uses: 'browser.open@1',
            role: 'reader',
            args: { path },
            timeout_ms: 30000,
          })
          return
        }
        if (!seenOpen) errors.steps = `${label}缺少打开步骤`
        if (step.action === 'press') {
          const key = step.key.trim()
          if (!validKeySequence(key)) {
            errors.steps = `${label}按键必须是受支持的固定键名或组合键`
          }
          builtSteps.push({
            id: stepId,
            uses: 'browser.press@1',
            role: 'reader',
            args: { key },
            timeout_ms: 15000,
          })
          return
        }
        if (step.action === 'wait') {
          const hasLocator = Boolean(
            step.locatorMode.trim() ||
              step.role.trim() ||
              step.name.trim() ||
              step.testid.trim() ||
              step.label.trim() ||
              step.placeholder.trim(),
          )
          const waitMode: WaitMode = step.waitMode || (step.path.trim() && !hasLocator ? 'path' : 'target')
          if (waitMode === 'path') {
            const path = step.path.trim()
            if (!path) {
              errors.steps = `${label}缺少等待站内路径`
            } else if (
              !path.startsWith('/') ||
              path.startsWith('//') ||
              path.includes('\\') ||
              path.includes('://') ||
              /[\u0000-\u001f\u007f]/.test(path) ||
              path.length > 2048
            ) {
              errors.steps = `${label}只允许站内路径，禁止任意网址`
            }
            builtSteps.push({
              id: stepId,
              uses: 'browser.wait@1',
              role: 'reader',
              args: { path },
              timeout_ms: 15000,
            })
            return
          }
        }
        const role = step.role.trim()
        const stepName = step.name.trim()
        const testid = step.testid.trim()
        const targetLabel = step.label.trim()
        const placeholder = step.placeholder.trim()
        const mode: LocatorMode = step.locatorMode
          ? step.locatorMode
          : testid && !(role || stepName || targetLabel || placeholder)
            ? 'testid'
            : role || stepName
              ? 'role'
              : targetLabel
                ? 'label'
                : placeholder
                  ? 'placeholder'
                  : ''
        let args: components['schemas']['Step']['args'] = {}
        if (mode === 'role') {
          if (testid || targetLabel || placeholder) {
            errors.steps = `${label}定位方式与字段不一致`
          }
          if (!STEP_ROLES.some((item) => item.value === role)) {
            errors.steps = `${label}控件角色不受支持`
          }
          if (!stepName || stepName.length > 120 || /[\u0000-\u001f\u007f]/.test(stepName)) {
            errors.steps = `${label}缺少控件名称`
          }
          args = { role, name: stepName }
        } else if (mode === 'testid') {
          if (role || stepName || targetLabel || placeholder) {
            errors.steps = `${label}定位方式与字段不一致`
          }
          if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(testid)) {
            errors.steps = `${label}测试标识无效`
          }
          args = { testid }
        } else if (mode === 'label') {
          if (role || stepName || testid || placeholder) {
            errors.steps = `${label}定位方式与字段不一致`
          }
          if (!targetLabel || targetLabel.length > 120 || /[\u0000-\u001f\u007f]/.test(targetLabel)) {
            errors.steps = `${label}缺少控件标签`
          }
          args = { label: targetLabel }
        } else if (mode === 'placeholder') {
          if (role || stepName || testid || targetLabel) {
            errors.steps = `${label}定位方式与字段不一致`
          }
          if (!placeholder || placeholder.length > 120 || /[\u0000-\u001f\u007f]/.test(placeholder)) {
            errors.steps = `${label}缺少占位符`
          }
          args = { placeholder }
        } else {
          errors.steps = `${label}缺少定位方式`
        }
        if (step.nth !== null) {
          if (!Number.isInteger(step.nth) || step.nth < 0 || step.nth > 9999) {
            errors.steps = `${label}可视匹配序号必须是 0 到 9999 的整数`
          } else {
            args.nth = step.nth
          }
        }
        if (step.action === 'fill') {
          const valueMode = step.valueMode || (step.valueRowKey.trim() && !step.value ? 'row' : 'literal')
          if (valueMode === 'row') {
            const key = step.valueRowKey.trim()
            if (!key || !rowKeys.includes(key)) {
              errors.steps = `${label}填写值需选择输入列`
            } else {
              builtRows.forEach((row, rowIndex) => {
                if (!(key in row.values)) {
                  errors.rows = `第 ${rowIndex + 1} 行（${row.id}）缺少填写列 ${key}`
                } else if (typeof row.values[key] !== 'string') {
                  errors.rows = `第 ${rowIndex + 1} 行（${row.id}）填写列 ${key} 必须是文本`
                } else if (
                  row.values[key].length > 1000 ||
                  /[\u0000-\u001f\u007f]/.test(row.values[key])
                ) {
                  errors.rows = `第 ${rowIndex + 1} 行（${row.id}）填写列 ${key} 无效或超过长度上限`
                }
              })
              args.value = { $: `row.${key}` }
            }
          } else {
            if (step.value.length > 1000 || /[\u0000-\u001f\u007f]/.test(step.value)) {
              errors.steps = `${label}填写值无效或超过长度上限`
            }
            args.value = step.value
          }
        }
        if (step.action === 'select') {
          const optionType = step.optionType || 'value'
          const optionName = optionType === 'label' ? '选项文本' : '选项值'
          const valueMode = step.valueMode || (step.valueRowKey.trim() && !step.value ? 'row' : 'literal')
          const argName = optionType === 'label' ? 'option_label' : 'value'
          if (valueMode === 'row') {
            const key = step.valueRowKey.trim()
            if (!key || !rowKeys.includes(key)) {
              errors.steps = `${label}${optionName}需选择输入列`
            } else {
              builtRows.forEach((row, rowIndex) => {
                const rowValue = row.values[key]
                if (!(key in row.values)) {
                  errors.rows = `第 ${rowIndex + 1} 行（${row.id}）缺少${optionName}列 ${key}`
                } else if (typeof rowValue !== 'string') {
                  errors.rows = `第 ${rowIndex + 1} 行（${row.id}）${optionName}列 ${key} 必须是文本`
                } else if (
                  rowValue.length === 0 ||
                  rowValue.length > MAX_OPTION_TEXT_LENGTH ||
                  /[\u0000-\u001f\u007f]/.test(rowValue) ||
                  (optionType === 'label' && !rowValue.trim())
                ) {
                  errors.rows = `第 ${rowIndex + 1} 行（${row.id}）${optionName}列 ${key} 无效或超过长度上限`
                }
              })
              args[argName] = { $: `row.${key}` }
            }
          } else {
            if (
              step.value.length === 0 ||
              step.value.length > MAX_OPTION_TEXT_LENGTH ||
              /[\u0000-\u001f\u007f]/.test(step.value) ||
              (optionType === 'label' && !step.value.trim())
            ) {
              errors.steps = `${label}${optionName}无效或超过长度上限`
            }
            args[argName] = step.value
          }
        }
        if (step.action === 'check') {
          const valueMode = step.valueMode || (step.valueRowKey.trim() && !step.value ? 'row' : 'literal')
          if (valueMode === 'row') {
            const key = step.valueRowKey.trim()
            if (!key || !rowKeys.includes(key)) {
              errors.steps = `${label}勾选值需选择输入列`
            } else {
              builtRows.forEach((row, rowIndex) => {
                if (!(key in row.values)) {
                  errors.rows = `第 ${rowIndex + 1} 行（${row.id}）缺少勾选列 ${key}`
                } else if (typeof row.values[key] !== 'boolean') {
                  errors.rows = `第 ${rowIndex + 1} 行（${row.id}）勾选列 ${key} 必须是布尔值`
                }
              })
              args.checked = { $: `row.${key}` }
            }
          } else {
            const checked = step.value.trim()
            if (checked !== 'true' && checked !== 'false') {
              errors.steps = `${label}勾选值只能是 true 或 false`
            }
            args.checked = checked === 'true'
          }
        }
        if (step.action === 'read') readStepIds.add(stepId)
        const uses = `browser.${step.action}@1` as components['schemas']['Step']['uses']
        builtSteps.push({
          id: stepId,
          uses,
          role: 'reader',
          args,
          timeout_ms: 15000,
        })
      })
      if (!steps.some((step) => step.action === 'read')) {
        errors.steps = '缺少文本读取步骤，无法核对独立期望'
      }

      const availableFacts = new Set(
        Array.from(readStepIds).map((stepId) => `facts.${stepId}.text`),
      )
      if (checks.length === 0) errors.checks = '至少需要一项检查项'
      const builtChecks: components['schemas']['ValueCheck'][] = []
      const seenCheckIds = new Set<string>()
      checks.forEach((check, index) => {
        const checkId = check.id.trim()
        if (!ID_PATTERN.test(checkId) || checkId.startsWith('sys_')) {
          errors.checks = `第 ${index + 1} 项检查项 ID 无效（不能以 sys_ 开头）`
        } else if (seenCheckIds.has(checkId)) {
          errors.checks = `重复的检查项 ID：${checkId}`
        }
        seenCheckIds.add(checkId)
        if (!availableFacts.has(check.actual)) {
          errors.checks = `第 ${index + 1} 项检查项必须读取已确认的文本读取步骤`
        }
        if (check.op !== 'eq') {
          errors.checks = `第 ${index + 1} 项检查项只支持等于`
        }
        let expected: components['schemas']['VarRef'] | string | number | boolean | null = null
        if (check.expectedMode === 'row') {
          const key = check.expectedRowKey.trim()
          if (!key || !rowKeys.includes(key)) {
            errors.checks = `第 ${index + 1} 项检查项需选择输入列`
          } else {
            builtRows.forEach((row, rowIndex) => {
              const value = row.values[key]
              if (typeof value !== 'string' || !value.trim()) {
                errors.rows = `第 ${rowIndex + 1} 行（${row.id}）缺少独立期望值 ${key}`
              }
            })
            expected = { $: `row.${key}` }
          }
        } else {
          if (check.expectedType !== 'text') {
            errors.checks = `第 ${index + 1} 项检查项的期望必须是文本`
          }
          const parsed = parseLiteral('text', check.expectedLiteral)
          if (parsed.ok && !String(parsed.value).trim()) {
            errors.checks = `第 ${index + 1} 项检查项缺少独立期望值，观察值不能自动充当期望`
          } else if (parsed.ok) {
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
          execution_binding: 'steps',
          cases: [
            {
              id: caseId.trim(),
              name: caseName.trim(),
              rows: builtRows,
              steps: builtSteps,
              checks: builtChecks,
            },
          ],
        },
        errors,
      }
    }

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
    if (checks.length === 0) errors.checks = '至少需要一项检查项'
    const builtChecks: components['schemas']['ValueCheck'][] = []
    const seenCheckIds = new Set<string>()
    checks.forEach((check, index) => {
      const checkId = check.id.trim()
      if (!ID_PATTERN.test(checkId) || checkId.startsWith('sys_')) {
        errors.checks = `第 ${index + 1} 项检查项 ID 无效（不能以 sys_ 开头）`
      } else if (seenCheckIds.has(checkId)) {
        errors.checks = `重复的检查项 ID：${checkId}`
      }
      seenCheckIds.add(checkId)
      if (!availableFacts.has(check.actual)) {
        errors.checks = `第 ${index + 1} 项检查项需选择已声明的事实字段`
      }
      let expected: components['schemas']['VarRef'] | string | number | boolean | null
      if (check.expectedMode === 'row') {
        const key = check.expectedRowKey.trim()
        if (!key || !rowKeys.includes(key)) {
          errors.checks = `第 ${index + 1} 项检查项需选择输入列`
          expected = null
        } else {
          expected = { $: `row.${key}` }
        }
      } else {
        const parsed = parseLiteral(check.expectedType, check.expectedLiteral)
        if (!parsed.ok) {
          errors.checks = `第 ${index + 1} 项检查项预期值：${parsed.message}`
          expected = null
        } else if ((check.op === 'gte' || check.op === 'lte') && typeof parsed.value !== 'number') {
          errors.checks = `第 ${index + 1} 项检查项使用 ${check.op} 时预期应为整数`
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
        execution_binding: 'external_sources',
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

  const replayMissing: string[] = []
  if (binding === 'steps') {
    if (steps.length === 0) replayMissing.push('缺少浏览器步骤')
    if (steps.length > 0 && steps[0].action !== 'open') {
      replayMissing.push('第 1 步必须先打开站内路径')
    }
    steps.forEach((step, index) => {
      const label = `第 ${index + 1} 步`
      if (!step.action) replayMissing.push(`${label}缺少动作类型`)
      if (!step.id.trim()) replayMissing.push(`${label}缺少步骤 ID`)
      if (step.action === 'open' && !step.path.trim()) {
        replayMissing.push(`${label}缺少站内路径`)
      }
      if (step.action === 'press' && !validKeySequence(step.key.trim())) {
        replayMissing.push(`${label}按键必须是受支持的固定键名或组合键`)
      }
      if (step.action === 'wait') {
        const hasLocator = Boolean(
          step.locatorMode.trim() ||
            step.role.trim() ||
            step.name.trim() ||
            step.testid.trim() ||
            step.label.trim() ||
            step.placeholder.trim(),
        )
        const waitMode: WaitMode = step.waitMode || (step.path.trim() && !hasLocator ? 'path' : 'target')
        if (waitMode === 'path' && !step.path.trim()) {
          replayMissing.push(`${label}缺少等待站内路径`)
        }
      }
      const waitsForTarget =
        step.action === 'wait'
          ? (step.waitMode || (step.path.trim() && !step.locatorMode && !step.role.trim() && !step.name.trim() && !step.testid.trim() && !step.label.trim() && !step.placeholder.trim() ? 'path' : 'target')) !== 'path'
          : false
      if (
        step.action === 'click' ||
        step.action === 'read' ||
        step.action === 'fill' ||
        step.action === 'select' ||
        step.action === 'check' ||
        step.action === 'hover' ||
        (step.action === 'wait' && waitsForTarget)
      ) {
        const mode = step.locatorMode
          ? step.locatorMode
          : step.testid.trim() &&
              !(step.role.trim() || step.name.trim() || step.label.trim() || step.placeholder.trim())
            ? 'testid'
            : step.role.trim() || step.name.trim()
              ? 'role'
              : step.label.trim()
                ? 'label'
                : step.placeholder.trim()
                  ? 'placeholder'
                  : ''
        if (mode === 'role' && (!step.role.trim() || !step.name.trim())) {
          replayMissing.push(`${label}缺少控件角色或名称`)
        }
        if (mode === 'testid' && !step.testid.trim()) {
          replayMissing.push(`${label}缺少测试标识`)
        }
        if (mode === 'label' && !step.label.trim()) {
          replayMissing.push(`${label}缺少控件标签`)
        }
        if (mode === 'placeholder' && !step.placeholder.trim()) {
          replayMissing.push(`${label}缺少占位符`)
        }
        if (!mode) replayMissing.push(`${label}缺少定位方式`)
        if (step.action === 'fill') {
          if (step.valueMode === 'row' && !step.valueRowKey.trim()) {
            replayMissing.push(`${label}填写值需选择输入列`)
          }
          if (step.valueMode !== 'row' && step.value.length > 1000) {
            replayMissing.push(`${label}填写值超过长度上限`)
          }
        }
        if (step.action === 'select') {
          const optionName = step.optionType === 'label' ? '选项文本' : '选项值'
          if (step.valueMode === 'row' && !step.valueRowKey.trim()) {
            replayMissing.push(`${label}${optionName}需选择输入列`)
          }
          if (
            step.valueMode !== 'row' &&
            (step.value.length === 0 || step.value.length > MAX_OPTION_TEXT_LENGTH)
          ) {
            replayMissing.push(`${label}${optionName}无效或超过长度上限`)
          }
        }
        if (step.action === 'check') {
          if (step.valueMode === 'row' && !step.valueRowKey.trim()) {
            replayMissing.push(`${label}勾选值需选择输入列`)
          }
          if (
            step.valueMode !== 'row' &&
            step.value.trim() !== 'true' &&
            step.value.trim() !== 'false'
          ) {
            replayMissing.push(`${label}勾选值只能是 true 或 false`)
          }
        }
      }
    })
    if (!steps.some((step) => step.action === 'read')) {
      replayMissing.push('缺少文本读取步骤，无法核对独立期望')
    }
    if (checks.length === 0) replayMissing.push('缺少检查项')
    checks.forEach((check, index) => {
      if (check.expectedMode === 'literal' && !check.expectedLiteral.trim()) {
        replayMissing.push(`第 ${index + 1} 项检查项缺少独立期望值`)
      }
      if (check.expectedMode === 'row' && !check.expectedRowKey.trim()) {
        replayMissing.push(`第 ${index + 1} 项检查项缺少输入列`)
      }
    })
  }

  if (published) {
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
              {binding === 'steps'
                ? '发布不会自动开始测试或批准发布检查。下一步请选择被测对象、被测版本和已配置的浏览器环境后从工作台开始测试。'
                : '发布不会自动开始测试或批准发布检查。下一步请为此版本选择被测对象和被测版本，导出回归测试请求后在项目内执行。'}
            </AlertDescription>
          </Alert>
          <div className="flex flex-wrap gap-2">
            <Button asChild>
              <Link to="/suites/$suiteId" params={{ suiteId: published.id }}>
                查看测试集版本与来源
              </Link>
            </Button>
            <Button variant="outline" asChild>
              <Link
                to="/runs"
                search={{ suiteId: published.id, suiteVersion: published.version }}
              >
                开始测试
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
        <CardTitle>测试集草稿</CardTitle>
        <CardDescription>
          草稿自动保存到服务端，离开页面或刷新后可继续编辑。确认输入、证据和检查项后再发布，已发布版本不可修改。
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
              <FieldLabel htmlFor="draft-name">测试集名称</FieldLabel>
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
              <FieldLabel htmlFor="draft-goal">业务任务</FieldLabel>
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
                if (value === 'external_sources' || value === 'steps') {
                  edit({
                    binding: value,
                    ...(value === 'steps' && steps.length === 0
                      ? { steps: newDraft(exploration).steps }
                      : {}),
                  })
                  setFieldErrors((prev) => ({ ...prev, binding: '', steps: '' }))
                }
              }}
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
            <FieldError>{fieldErrors.binding}</FieldError>
          </Field>

          {binding === 'steps' && (
            <section id="draft-steps" className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-medium">站点与浏览器步骤</h3>
                  <p className="text-xs text-muted-foreground">
                    站点 <span className="font-mono">{exploration.url}</span> · 来源探索{' '}
                    <span className="font-mono">{exploration.id}</span> · 确认复核{' '}
                    <span className="font-mono">{review.id}</span>
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => addStep('open')}
                  >
                    <PlusIcon />
                    添加打开步骤
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => addStep('click')}
                  >
                    <PlusIcon />
                    添加点击步骤
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => addStep('fill')}
                  >
                    <PlusIcon />
                    添加填写步骤
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => addStep('press')}
                  >
                    <PlusIcon />
                    添加按键步骤
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => addStep('select')}
                  >
                    <PlusIcon />
                    添加选择步骤
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => addStep('check')}
                  >
                    <PlusIcon />
                    添加勾选步骤
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => addStep('hover')}
                  >
                    <PlusIcon />
                    添加悬停步骤
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => addStep('wait')}
                  >
                    <PlusIcon />
                    添加等待步骤
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => addStep('read')}
                  >
                    <PlusIcon />
                    添加读取步骤
                  </Button>
                </div>
              </div>
              {replayMissing.length > 0 && (
                <Alert>
                  <AlertTitle>缺少的配置</AlertTitle>
                  <AlertDescription>
                    <ul className="list-disc pl-5">
                      {replayMissing.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              )}
              {fieldErrors.steps && <FieldError>{fieldErrors.steps}</FieldError>}
              {steps.length === 0 && (
                <EmptyState
                  compact
                  title="还没有浏览器步骤"
                  description="从已确认探索选择可回放路径，或添加打开、点击、填写、按键、选择、勾选、悬停、等待、读取步骤。"
                />
              )}
              {steps.map((step, stepIndex) => {
                const label = `第 ${stepIndex + 1} 步`
                const hasLocatorFields = Boolean(
                  step.locatorMode ||
                    step.role.trim() ||
                    step.name.trim() ||
                    step.testid.trim() ||
                    step.label.trim() ||
                    step.placeholder.trim(),
                )
                const waitPath =
                  step.action === 'wait' &&
                  (step.waitMode || (step.path.trim() && !hasLocatorFields ? 'path' : 'target')) ===
                    'path'
                const hasLocatorPanel =
                  !waitPath &&
                  ['click', 'read', 'fill', 'select', 'check', 'hover', 'wait'].includes(
                    step.action,
                  )
                const mode: LocatorMode =
                  step.action === 'open' || step.action === 'press' || waitPath
                    ? ''
                    : step.locatorMode
                      ? step.locatorMode
                      : step.testid.trim() &&
                          !(
                            step.role.trim() ||
                            step.name.trim() ||
                            step.label.trim() ||
                            step.placeholder.trim()
                          )
                        ? 'testid'
                        : step.role.trim() || step.name.trim()
                          ? 'role'
                          : step.label.trim()
                            ? 'label'
                            : step.placeholder.trim()
                              ? 'placeholder'
                              : ''
                return (
                  <div
                    key={stepIndex}
                    className="flex flex-col gap-3 rounded-lg border p-3"
                  >
                    <div className="flex flex-wrap items-end gap-3">
                      <span className="pb-2 text-xs font-medium text-muted-foreground">
                        {label}
                      </span>
                      <Field className="w-36">
                        <FieldLabel htmlFor={`draft-step-${stepIndex}-action`}>动作</FieldLabel>
                        <NativeSelect
                          id={`draft-step-${stepIndex}-action`}
                          aria-label={`${label}动作`}
                          className="w-full"
                          value={step.action}
                          onChange={(event) => {
                            const action = event.target.value as StepAction
                            const needsLocator =
                              action === 'click' ||
                              action === 'read' ||
                              action === 'fill' ||
                              action === 'select' ||
                              action === 'check' ||
                              action === 'hover' ||
                              action === 'wait'
                            const valueAction =
                              action === 'fill' || action === 'select' || action === 'check'
                            updateStep(stepIndex, {
                              action,
                              locatorMode:
                                action === 'read'
                                  ? 'testid'
                                  : needsLocator
                                    ? 'role'
                                    : '',
                              path: action === 'open' || action === 'wait' ? step.path : '',
                              role: needsLocator ? step.role : '',
                              name: needsLocator ? step.name : '',
                              testid: needsLocator ? step.testid : '',
                              label: needsLocator ? step.label : '',
                              placeholder: needsLocator ? step.placeholder : '',
                              nth: needsLocator ? step.nth : null,
                              valueMode: valueAction ? step.valueMode || 'literal' : '',
                              value: valueAction ? step.value : '',
                              valueRowKey: valueAction ? step.valueRowKey : '',
                              key: action === 'press' ? step.key : '',
                              optionType:
                                action === 'select' ? step.optionType || 'value' : '',
                              waitMode: action === 'wait' ? step.waitMode || 'target' : '',
                            })
                          }}
                        >
                          <NativeSelectOption value="">请选择</NativeSelectOption>
                          <NativeSelectOption value="open">
                            {ACTION_LABELS.open}
                          </NativeSelectOption>
                          <NativeSelectOption value="click">
                            {ACTION_LABELS.click}
                          </NativeSelectOption>
                          <NativeSelectOption value="fill">
                            {ACTION_LABELS.fill}
                          </NativeSelectOption>
                          <NativeSelectOption value="press">
                            {ACTION_LABELS.press}
                          </NativeSelectOption>
                          <NativeSelectOption value="select">
                            {ACTION_LABELS.select}
                          </NativeSelectOption>
                          <NativeSelectOption value="check">
                            {ACTION_LABELS.check}
                          </NativeSelectOption>
                          <NativeSelectOption value="hover">
                            {ACTION_LABELS.hover}
                          </NativeSelectOption>
                          <NativeSelectOption value="wait">
                            {ACTION_LABELS.wait}
                          </NativeSelectOption>
                          <NativeSelectOption value="read">
                            {ACTION_LABELS.read}
                          </NativeSelectOption>
                        </NativeSelect>
                      </Field>
                      <Field className="min-w-32 flex-1">
                        <FieldLabel htmlFor={`draft-step-${stepIndex}-id`}>步骤 ID</FieldLabel>
                        <Input
                          id={`draft-step-${stepIndex}-id`}
                          aria-label={`${label} ID`}
                          value={step.id}
                          onChange={(event) =>
                            updateStep(stepIndex, { id: event.target.value })
                          }
                        />
                      </Field>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={`移除${label}`}
                        onClick={() =>
                          setSteps((prev) => prev.filter((_, index) => index !== stepIndex))
                        }
                      >
                        <Trash2Icon />
                        移除步骤
                      </Button>
                    </div>
                    {step.action === 'open' && (
                      <Field>
                        <FieldLabel htmlFor={`draft-step-${stepIndex}-path`}>
                          站内打开路径
                        </FieldLabel>
                        <Input
                          id={`draft-step-${stepIndex}-path`}
                          aria-label={`${label}站内路径`}
                          placeholder="/selftest"
                          value={step.path}
                          onChange={(event) =>
                            updateStep(stepIndex, { path: event.target.value })
                          }
                        />
                        <FieldDescription>仅允许站内绝对路径，不能填写完整网址。</FieldDescription>
                      </Field>
                    )}
                    {step.action === 'press' && (
                      <Field>
                        <FieldLabel htmlFor={`draft-step-${stepIndex}-key`}>按键</FieldLabel>
                        <Input
                          id={`draft-step-${stepIndex}-key`}
                          aria-label={`${label}按键`}
                          placeholder="Enter 或 Control+A"
                          value={step.key}
                          onChange={(event) =>
                            updateStep(stepIndex, { key: event.target.value })
                          }
                        />
                        <FieldDescription>
                          固定键名或组合键，例如 Enter、Tab、Control+A、Shift+Tab。
                        </FieldDescription>
                      </Field>
                    )}
                    {step.action === 'wait' && (
                      <div className="flex flex-wrap items-end gap-3">
                        <Field className="w-48">
                          <FieldLabel htmlFor={`draft-step-${stepIndex}-wait-mode`}>
                            等待方式
                          </FieldLabel>
                          <NativeSelect
                            id={`draft-step-${stepIndex}-wait-mode`}
                            aria-label={`${label}等待方式`}
                            className="w-full"
                            value={waitPath ? 'path' : 'target'}
                            onChange={(event) =>
                              updateStep(stepIndex, {
                                waitMode: event.target.value as WaitMode,
                              })
                            }
                          >
                            <NativeSelectOption value="target">等待目标可见</NativeSelectOption>
                            <NativeSelectOption value="path">等待站内路径到达</NativeSelectOption>
                          </NativeSelect>
                        </Field>
                        {waitPath && (
                          <Field className="min-w-40 flex-1">
                            <FieldLabel htmlFor={`draft-step-${stepIndex}-wait-path`}>
                              等待站内路径
                            </FieldLabel>
                            <Input
                              id={`draft-step-${stepIndex}-wait-path`}
                              aria-label={`${label}等待路径`}
                              placeholder="/async"
                              value={step.path}
                              onChange={(event) =>
                                updateStep(stepIndex, { path: event.target.value })
                              }
                            />
                            <FieldDescription>仅允许站内绝对路径，不能填写完整网址。</FieldDescription>
                          </Field>
                        )}
                      </div>
                    )}
                    {hasLocatorPanel && (
                      <div className="flex flex-col gap-3">
                        <div className="flex flex-wrap items-end gap-3">
                          <Field className="w-40">
                            <FieldLabel htmlFor={`draft-step-${stepIndex}-mode`}>
                              定位方式
                            </FieldLabel>
                            <NativeSelect
                              id={`draft-step-${stepIndex}-mode`}
                              aria-label={`${label}定位方式`}
                              className="w-full"
                              value={mode}
                              onChange={(event) => {
                                const next = event.target.value as LocatorMode
                                updateStep(stepIndex, {
                                  locatorMode: next,
                                  role: next === 'role' ? step.role : '',
                                  name: next === 'role' ? step.name : '',
                                  testid: next === 'testid' ? step.testid : '',
                                  label: next === 'label' ? step.label : '',
                                  placeholder: next === 'placeholder' ? step.placeholder : '',
                                })
                              }}
                            >
                              <NativeSelectOption value="role">角色与名称</NativeSelectOption>
                              <NativeSelectOption value="testid">稳定测试标识</NativeSelectOption>
                              <NativeSelectOption value="label">标签</NativeSelectOption>
                              <NativeSelectOption value="placeholder">占位符</NativeSelectOption>
                            </NativeSelect>
                          </Field>
                          {mode === 'role' ? (
                            <>
                              <Field className="w-44">
                                <FieldLabel htmlFor={`draft-step-${stepIndex}-role`}>
                                  控件角色
                                </FieldLabel>
                                <NativeSelect
                                  id={`draft-step-${stepIndex}-role`}
                                  aria-label={`${label}控件角色`}
                                  className="w-full"
                                  value={step.role}
                                  onChange={(event) =>
                                    updateStep(stepIndex, { role: event.target.value })
                                  }
                                >
                                  <NativeSelectOption value="">请选择角色</NativeSelectOption>
                                  {STEP_ROLES.map((role) => (
                                    <NativeSelectOption key={role.value} value={role.value}>
                                      {role.label}
                                    </NativeSelectOption>
                                  ))}
                                </NativeSelect>
                              </Field>
                              <Field className="min-w-40 flex-1">
                                <FieldLabel htmlFor={`draft-step-${stepIndex}-name`}>
                                  控件名称
                                </FieldLabel>
                                <Input
                                  id={`draft-step-${stepIndex}-name`}
                                  aria-label={`${label}控件名称`}
                                  value={step.name}
                                  onChange={(event) =>
                                    updateStep(stepIndex, { name: event.target.value })
                                  }
                                />
                              </Field>
                            </>
                          ) : mode === 'testid' ? (
                            <Field className="min-w-40 flex-1">
                              <FieldLabel htmlFor={`draft-step-${stepIndex}-testid`}>
                                测试标识
                              </FieldLabel>
                              <Input
                                id={`draft-step-${stepIndex}-testid`}
                                aria-label={`${label}测试标识`}
                                value={step.testid}
                                onChange={(event) =>
                                  updateStep(stepIndex, { testid: event.target.value })
                                }
                              />
                            </Field>
                          ) : mode === 'label' ? (
                            <Field className="min-w-40 flex-1">
                              <FieldLabel htmlFor={`draft-step-${stepIndex}-label`}>
                                控件标签
                              </FieldLabel>
                              <Input
                                id={`draft-step-${stepIndex}-label`}
                                aria-label={`${label}控件标签`}
                                value={step.label}
                                onChange={(event) =>
                                  updateStep(stepIndex, { label: event.target.value })
                                }
                              />
                            </Field>
                          ) : (
                            <Field className="min-w-40 flex-1">
                              <FieldLabel htmlFor={`draft-step-${stepIndex}-placeholder`}>
                                占位符
                              </FieldLabel>
                              <Input
                                id={`draft-step-${stepIndex}-placeholder`}
                                aria-label={`${label}占位符`}
                                value={step.placeholder}
                                onChange={(event) =>
                                  updateStep(stepIndex, { placeholder: event.target.value })
                                }
                              />
                            </Field>
                          )}
                          <Field className="w-32">
                            <FieldLabel htmlFor={`draft-step-${stepIndex}-nth`}>
                              匹配序号
                            </FieldLabel>
                            <Input
                              id={`draft-step-${stepIndex}-nth`}
                              aria-label={`${label}匹配序号`}
                              type="number"
                              min={0}
                              step={1}
                              placeholder="可选"
                              value={step.nth ?? ''}
                              onChange={(event) => {
                                const raw = event.target.value
                                updateStep(stepIndex, {
                                  nth: raw === '' ? null : Number(raw),
                                })
                              }}
                            />
                            <FieldDescription>可视匹配序号，从 0 开始。</FieldDescription>
                          </Field>
                        </div>
                        {step.action === 'fill' && (
                          <div className="flex flex-wrap items-end gap-3">
                            <Field className="w-40">
                              <FieldLabel htmlFor={`draft-step-${stepIndex}-value-mode`}>
                                填写值来源
                              </FieldLabel>
                              <NativeSelect
                                id={`draft-step-${stepIndex}-value-mode`}
                                aria-label={`${label}填写值来源`}
                                className="w-full"
                                value={step.valueMode || 'literal'}
                                onChange={(event) =>
                                  updateStep(stepIndex, {
                                    valueMode: event.target.value as FillValueMode,
                                  })
                                }
                              >
                                <NativeSelectOption value="literal">固定值</NativeSelectOption>
                                <NativeSelectOption value="row">引用输入列</NativeSelectOption>
                              </NativeSelect>
                            </Field>
                            {step.valueMode === 'row' ? (
                              <Field className="min-w-40 flex-1">
                                <FieldLabel htmlFor={`draft-step-${stepIndex}-value-row`}>
                                  填写值输入列
                                </FieldLabel>
                                <NativeSelect
                                  id={`draft-step-${stepIndex}-value-row`}
                                  aria-label={`${label}填写值输入列`}
                                  className="w-full"
                                  value={step.valueRowKey}
                                  onChange={(event) =>
                                    updateStep(stepIndex, { valueRowKey: event.target.value })
                                  }
                                >
                                  <NativeSelectOption value="">请选择输入列</NativeSelectOption>
                                  {rowKeys.map((key) => (
                                    <NativeSelectOption key={key} value={key}>
                                      {key}
                                    </NativeSelectOption>
                                  ))}
                                </NativeSelect>
                              </Field>
                            ) : (
                              <Field className="min-w-40 flex-1">
                                <FieldLabel htmlFor={`draft-step-${stepIndex}-value`}>
                                  填写值
                                </FieldLabel>
                                <Input
                                  id={`draft-step-${stepIndex}-value`}
                                  aria-label={`${label}填写值`}
                                  value={step.value}
                                  onChange={(event) =>
                                    updateStep(stepIndex, { value: event.target.value })
                                  }
                                />
                              </Field>
                            )}
                          </div>
                        )}
                        {step.action === 'select' && (
                          <div className="flex flex-wrap items-end gap-3">
                            <Field className="w-40">
                              <FieldLabel htmlFor={`draft-step-${stepIndex}-option-type`}>
                                选项匹配方式
                              </FieldLabel>
                              <NativeSelect
                                id={`draft-step-${stepIndex}-option-type`}
                                aria-label={`${label}选项匹配方式`}
                                className="w-full"
                                value={step.optionType || 'value'}
                                onChange={(event) =>
                                  updateStep(stepIndex, {
                                    optionType: event.target.value as OptionType,
                                  })
                                }
                              >
                                <NativeSelectOption value="value">选项值</NativeSelectOption>
                                <NativeSelectOption value="label">选项文本</NativeSelectOption>
                              </NativeSelect>
                            </Field>
                            <Field className="w-40">
                              <FieldLabel htmlFor={`draft-step-${stepIndex}-value-mode`}>
                                选项来源
                              </FieldLabel>
                              <NativeSelect
                                id={`draft-step-${stepIndex}-value-mode`}
                                aria-label={`${label}选项值来源`}
                                className="w-full"
                                value={step.valueMode || 'literal'}
                                onChange={(event) =>
                                  updateStep(stepIndex, {
                                    valueMode: event.target.value as FillValueMode,
                                  })
                                }
                              >
                                <NativeSelectOption value="literal">固定值</NativeSelectOption>
                                <NativeSelectOption value="row">引用输入列</NativeSelectOption>
                              </NativeSelect>
                            </Field>
                            {(step.valueMode || 'literal') === 'row' ? (
                              <Field className="min-w-40 flex-1">
                                <FieldLabel htmlFor={`draft-step-${stepIndex}-value-row`}>
                                  选项值输入列
                                </FieldLabel>
                                <NativeSelect
                                  id={`draft-step-${stepIndex}-value-row`}
                                  aria-label={`${label}选项值输入列`}
                                  className="w-full"
                                  value={step.valueRowKey}
                                  onChange={(event) =>
                                    updateStep(stepIndex, { valueRowKey: event.target.value })
                                  }
                                >
                                  <NativeSelectOption value="">请选择输入列</NativeSelectOption>
                                  {rowKeys.map((key) => (
                                    <NativeSelectOption key={key} value={key}>
                                      {key}
                                    </NativeSelectOption>
                                  ))}
                                </NativeSelect>
                              </Field>
                            ) : (
                              <Field className="min-w-40 flex-1">
                                <FieldLabel htmlFor={`draft-step-${stepIndex}-value`}>
                                  {step.optionType === 'label' ? '选项文本' : '选项值'}
                                </FieldLabel>
                                <Input
                                  id={`draft-step-${stepIndex}-value`}
                                  aria-label={`${label}选项值`}
                                  value={step.value}
                                  onChange={(event) =>
                                    updateStep(stepIndex, { value: event.target.value })
                                  }
                                />
                              </Field>
                            )}
                          </div>
                        )}
                        {step.action === 'check' && (
                          <div className="flex flex-wrap items-end gap-3">
                            <Field className="w-40">
                              <FieldLabel htmlFor={`draft-step-${stepIndex}-value-mode`}>
                                勾选值来源
                              </FieldLabel>
                              <NativeSelect
                                id={`draft-step-${stepIndex}-value-mode`}
                                aria-label={`${label}勾选值来源`}
                                className="w-full"
                                value={step.valueMode || 'literal'}
                                onChange={(event) =>
                                  updateStep(stepIndex, {
                                    valueMode: event.target.value as FillValueMode,
                                  })
                                }
                              >
                                <NativeSelectOption value="literal">固定值</NativeSelectOption>
                                <NativeSelectOption value="row">引用输入列</NativeSelectOption>
                              </NativeSelect>
                            </Field>
                            {(step.valueMode || 'literal') === 'row' ? (
                              <Field className="min-w-40 flex-1">
                                <FieldLabel htmlFor={`draft-step-${stepIndex}-value-row`}>
                                  勾选值输入列
                                </FieldLabel>
                                <NativeSelect
                                  id={`draft-step-${stepIndex}-value-row`}
                                  aria-label={`${label}勾选值输入列`}
                                  className="w-full"
                                  value={step.valueRowKey}
                                  onChange={(event) =>
                                    updateStep(stepIndex, { valueRowKey: event.target.value })
                                  }
                                >
                                  <NativeSelectOption value="">请选择输入列</NativeSelectOption>
                                  {rowKeys.map((key) => (
                                    <NativeSelectOption key={key} value={key}>
                                      {key}
                                    </NativeSelectOption>
                                  ))}
                                </NativeSelect>
                              </Field>
                            ) : (
                              <Field className="w-40">
                                <FieldLabel htmlFor={`draft-step-${stepIndex}-value`}>
                                  勾选状态
                                </FieldLabel>
                                <NativeSelect
                                  id={`draft-step-${stepIndex}-value`}
                                  aria-label={`${label}勾选状态`}
                                  className="w-full"
                                  value={step.value === 'false' ? 'false' : 'true'}
                                  onChange={(event) =>
                                    updateStep(stepIndex, { value: event.target.value })
                                  }
                                >
                                  <NativeSelectOption value="true">勾选 true</NativeSelectOption>
                                  <NativeSelectOption value="false">取消勾选 false</NativeSelectOption>
                                </NativeSelect>
                              </Field>
                            )}
                          </div>
                        )}
                        {step.action === 'read' && (
                          <p className="text-xs text-muted-foreground">
                            观察值（仅供参考，不会自动填为期望）：
                            <span className="font-mono" data-testid={`observed-${stepIndex}`}>
                              {step.observedText || '（未观察到文字）'}
                            </span>
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </section>
          )}

          <section className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-medium">样例</h3>
                <p className="text-xs text-muted-foreground">
                  {binding === 'steps'
                    ? '每个样例对应一次样例测试；固定期望可留空输入字段，按样例期望请添加输入字段。'
                    : '每个样例对应一次样例测试的业务输入。'}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  setRows((prev) => [
                    ...prev,
                    {
                      id: `row-${prev.length + 1}`,
                      fields:
                        binding === 'steps'
                          ? []
                          : [{ key: '', type: 'text', value: '' }],
                    },
                  ])
                }
              >
                <PlusIcon />
                添加样例
              </Button>
            </div>
            {fieldErrors.rows && <FieldError>{fieldErrors.rows}</FieldError>}
            {rows.map((row, rowIndex) => (
              <div key={rowIndex} className="flex flex-col gap-3 rounded-lg border p-3">
                <div className="flex flex-wrap items-end gap-3">
                  <Field className="min-w-40 flex-1">
                    <FieldLabel htmlFor={`draft-row-${rowIndex}-id`}>样例 ID</FieldLabel>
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
                    aria-label={`移除样例 ${rowIndex + 1}`}
                    disabled={rows.length <= 1}
                    onClick={() => setRows((prev) => prev.filter((_, i) => i !== rowIndex))}
                  >
                    <Trash2Icon />
                    移除样例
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
                      aria-label={`移除样例 ${rowIndex + 1} 字段 ${fieldIndex + 1}`}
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
                    aria-label={`为样例 ${rowIndex + 1} 添加输入字段`}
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

          {binding !== 'steps' && (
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

          )}

          <section className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-medium">检查项</h3>
                <p className="text-xs text-muted-foreground">
                  {binding === 'steps'
                    ? '读取到的文字必须匹配你确认的独立期望；关键检查项失败会阻断发布检查，未读到的步骤记为无法判定。'
                    : '明确必须满足与禁止出现的业务结果；关键检查项失败会阻断发布检查。'}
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
                添加检查项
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
                  <TableHead>失败时阻断发布检查</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {checks.map((check, index) => (
                  <TableRow key={index}>
                    <TableCell>
                      <Input
                        aria-label={`检查项 ${index + 1} ID`}
                        value={check.id}
                        onChange={(event) =>
                          updateCheck(index, { id: event.target.value })
                        }
                      />
                    </TableCell>
                    <TableCell>
                      <NativeSelect
                        aria-label={`检查项 ${index + 1} 事实字段`}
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
                        aria-label={`检查项 ${index + 1} 算子`}
                        value={check.op}
                        onChange={(event) =>
                          updateCheck(index, { op: event.target.value as CheckDraft['op'] })
                        }
                      >
                        <NativeSelectOption value="eq">等于</NativeSelectOption>
                        {binding !== 'steps' && (
                          <>
                            <NativeSelectOption value="gte">大于等于</NativeSelectOption>
                            <NativeSelectOption value="lte">小于等于</NativeSelectOption>
                          </>
                        )}
                      </NativeSelect>
                    </TableCell>
                    <TableCell>
                      <NativeSelect
                        aria-label={`检查项 ${index + 1} 预期来源`}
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
                          aria-label={`检查项 ${index + 1} 输入列`}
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
                            aria-label={`检查项 ${index + 1} 预期类型`}
                            value={check.expectedType}
                            onChange={(event) =>
                              updateCheck(index, {
                                expectedType: event.target.value as ValueType,
                              })
                            }
                          >
                            <NativeSelectOption value="text">文本</NativeSelectOption>
                            {binding !== 'steps' && (
                              <>
                                <NativeSelectOption value="int">整数</NativeSelectOption>
                                <NativeSelectOption value="bool">布尔</NativeSelectOption>
                              </>
                            )}
                          </NativeSelect>
                          {check.expectedType === 'bool' ? (
                            <NativeSelect
                              aria-label={`检查项 ${index + 1} 预期布尔值`}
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
                              aria-label={`检查项 ${index + 1} 预期值`}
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
                        aria-label={`检查项 ${index + 1} 失败时阻断发布检查`}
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

          {binding === 'steps' && (
            <section className="flex flex-col gap-2 rounded-lg border p-3">
              <h3 className="text-sm font-medium">发布预览</h3>
              <p className="text-xs text-muted-foreground">
                发布后生成不可变浏览器步骤版本；运行时不调用模型，登录按授权站点策略处理，不保存登录动作。
              </p>
              <ol className="list-decimal pl-5 text-xs">
                {steps.map((step, index) => (
                  <li key={index}>
                    {step.action ? ACTION_LABELS[step.action] : '未选择动作'}{' '}
                    <span className="font-mono">{step.id || '（缺少步骤 ID）'}</span>
                    {' · '}
                    {step.action === 'open'
                      ? step.path || '（缺少路径）'
                      : step.action === 'press'
                        ? `key=${step.key || '（缺少）'}`
                        : step.action === 'wait' &&
                            (step.waitMode ||
                              (!step.locatorMode &&
                                !step.role &&
                                !step.name &&
                                !step.testid &&
                                !step.label &&
                                !step.placeholder &&
                                step.path)) === 'path'
                          ? `path=${step.path || '（缺少）'}`
                          : step.action === 'read' ||
                              step.action === 'click' ||
                              step.action === 'fill' ||
                              step.action === 'select' ||
                              step.action === 'check' ||
                              step.action === 'hover' ||
                              step.action === 'wait'
                            ? `${
                                step.locatorMode === 'testid' ||
                                (!step.locatorMode &&
                                  step.testid &&
                                  !step.role &&
                                  !step.name &&
                                  !step.label &&
                                  !step.placeholder)
                                  ? `testid=${step.testid || '（缺少）'}`
                                  : step.locatorMode === 'label' ||
                                      (!step.locatorMode && step.label && !step.role && !step.name)
                                    ? `label=${step.label || '（缺少）'}`
                                    : step.locatorMode === 'placeholder' ||
                                        (!step.locatorMode &&
                                          step.placeholder &&
                                          !step.role &&
                                          !step.name)
                                      ? `placeholder=${step.placeholder || '（缺少）'}`
                                      : `role=${step.role || '（缺少）'} name=${step.name || '（缺少）'}`
                              }${step.nth !== null ? ` nth=${step.nth}` : ''}${
                                step.action === 'fill'
                                  ? step.valueMode === 'row'
                                    ? ` value=row.${step.valueRowKey || '（缺少）'}`
                                    : ` value=${step.value || '（空）'}`
                                  : step.action === 'select'
                                    ? ` ${step.optionType === 'label' ? 'option_label' : 'value'}=${
                                        step.valueMode === 'row'
                                          ? `row.${step.valueRowKey || '（缺少）'}`
                                          : step.value || '（空）'
                                      }`
                                    : step.action === 'check'
                                      ? ` checked=${
                                          step.valueMode === 'row'
                                            ? `row.${step.valueRowKey || '（缺少）'}`
                                            : step.value || 'false'
                                        }`
                                      : ''
                              }`
                            : '—'}
                    {step.action === 'read' && step.observedText
                      ? `（观察值参考：${step.observedText}）`
                      : ''}
                  </li>
                ))}
              </ol>
              <p className="text-xs text-muted-foreground">
                检查项 {checks.length} 项，其中失败时阻断发布检查{' '}
                {checks.filter((check) => check.block).length} 项
              </p>
            </section>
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
