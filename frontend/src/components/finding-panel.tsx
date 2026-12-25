import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useMemo, useRef, useState, type FormEvent } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { RunLink } from '@/components/run-link'
import { StatusBadge } from '@/components/status-badge'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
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
import {
  buildRegressionCandidate,
  previewRegressionCollection,
  type RegressionOrigin,
} from '@/lib/collect-regression'
import { formatMs, shortId } from '@/lib/format'
import { columnLabel } from '@/lib/suite-editor'
import {
  checkStatusMeta,
  decisionMeta,
  executionModeLabel,
  selectionKindLabels,
  verdictMeta,
  type BadgeMeta,
  type BuildOption,
  type ExecutionMode,
} from '@/lib/run-status'

type Run = components['schemas']['Run']
type Finding = components['schemas']['Finding']
type FindingState = components['schemas']['FindingState']
type FindingOrigin = components['schemas']['FindingOrigin']
type FindingRetest = components['schemas']['FindingRetest']
type ManualSuiteDraft = components['schemas']['ManualSuiteDraft']

export type RetestSource = 'live' | 'imported'
export type RetestScope = 'selected' | 'all'

export interface RetestSearchParams {
  systemId?: string
  buildId?: string
  suiteId?: string
  suiteVersion?: number
  repeats?: number
  caseId?: string
  rowId?: string
}

const SOURCE_LABELS: Record<RetestSource, string> = {
  live: '平台执行',
  imported: '导入评测',
}

function conditionRows(conditions: Record<string, unknown>): Array<{ caseId: string; rowId: string }> | null {
  const rows = conditions.rows
  if (!Array.isArray(rows)) return null
  const parsed: Array<{ caseId: string; rowId: string }> = []
  for (const item of rows) {
    if (Array.isArray(item)) {
      if (typeof item[0] !== 'string' || typeof item[1] !== 'string') return null
      parsed.push({ caseId: item[0], rowId: item[1] })
      continue
    }
    if (item === null || typeof item !== 'object') return null
    const record = item as Record<string, unknown>
    if (typeof record.case_id !== 'string' || typeof record.row_id !== 'string') return null
    parsed.push({ caseId: record.case_id, rowId: record.row_id })
  }
  return parsed
}

export function validateRetestPrefill(
  finding: Finding,
  options: { source: RetestSource; scope: RetestScope | undefined; search?: RetestSearchParams },
): string | null {
  const origin = finding.origin
  if (!origin || !origin.run_id) return '未取得原问题记录，请返回重新选择。'
  if (!options.scope) return '缺少有效的复测范围，请从原问题重新发起预填。'
  if (origin.source !== options.source) {
    return `原运行来源是${SOURCE_LABELS[origin.source]}，不能在${SOURCE_LABELS[options.source]}页面预填复测。`
  }
  const requiredOrigin: Array<[string, unknown]> = [
    ['被测对象', origin.system_id],
    ['被测版本', origin.build_id],
    ['测试集', origin.suite_id],
    ['测试集版本', origin.suite_version],
    ['目标样例用例', origin.case_id],
    ['目标样例', origin.row_id],
  ]
  const missingOrigin = requiredOrigin.filter(([, value]) => !value).map(([label]) => label)
  if (!Number.isInteger(origin.repeats) || origin.repeats < 1 || origin.repeats > 10) {
    missingOrigin.push('重复次数')
  }
  if (missingOrigin.length > 0) {
    return `原问题缺少有效的原测试条件：${missingOrigin.join('、')}。请返回重新选择。`
  }
  const conditions = origin.conditions
  if (!conditions || typeof conditions !== 'object') {
    return '原问题缺少有效的原测试条件，无法核对预填信息。请返回重新选择。'
  }
  const missingKeys = [
    'system_id',
    'suite_id',
    'suite_version',
    'source_kind',
    'repeats',
    'rows',
    'device',
    'data_seed',
    'execution_mode',
  ].filter((key) => !Object.hasOwn(conditions, key))
  if (missingKeys.length > 0) {
    return `原问题缺少有效的原测试条件（${missingKeys.join('、')}），无法预填。请返回重新选择。`
  }
  const rows = conditionRows(conditions)
  if (rows === null || rows.length === 0) {
    return '原问题缺少有效的原测试样例范围，无法预填。请返回重新选择。'
  }
  const device = conditions.device
  if (device !== null && typeof device !== 'string') {
    return '原问题原条件中的设备无效，无法预填。请返回重新选择。'
  }
  const seed = conditions.data_seed
  if (seed !== null && typeof seed !== 'string' && typeof seed !== 'number') {
    return '原问题原条件中的数据种子无效，无法预填。请返回重新选择。'
  }
  if (conditions.execution_mode !== null && typeof conditions.execution_mode !== 'string') {
    return '原问题原条件中的执行方式无效，无法预填。请返回重新选择。'
  }
  if (origin.source === 'live' && typeof conditions.execution_mode !== 'string') {
    return '原问题缺少有效的执行方式条件，无法预填。请返回重新选择。'
  }
  const conditionMismatches: string[] = []
  if (conditions.system_id !== origin.system_id) conditionMismatches.push('被测对象')
  if (conditions.suite_id !== origin.suite_id) conditionMismatches.push('测试集')
  if (conditions.suite_version !== origin.suite_version) conditionMismatches.push('测试集版本')
  if (conditions.source_kind !== origin.source) conditionMismatches.push('来源')
  if (conditions.repeats !== origin.repeats) conditionMismatches.push('重复次数')
  if (conditionMismatches.length > 0) {
    return `原问题记录与原运行条件不一致（${conditionMismatches.join('、')}），请返回重新选择。`
  }
  const targetIncluded = rows.some(
    (row) => row.caseId === origin.case_id && row.rowId === origin.row_id,
  )
  if (options.scope === 'selected' && !targetIncluded) {
    return '原问题记录的目标样例不在原测试条件范围内，请返回重新选择。'
  }
  const search = options.search
  const searchMismatches: string[] = []
  if (search?.systemId !== undefined && search.systemId !== origin.system_id) searchMismatches.push('被测对象')
  if (search?.buildId !== undefined && search.buildId !== origin.build_id) searchMismatches.push('原被测版本')
  if (search?.suiteId !== undefined && search.suiteId !== origin.suite_id) searchMismatches.push('测试集')
  if (search?.suiteVersion !== undefined && search.suiteVersion !== origin.suite_version) {
    searchMismatches.push('测试集版本')
  }
  if (search?.repeats !== undefined && search.repeats !== origin.repeats) searchMismatches.push('重复次数')
  if (search?.caseId !== undefined && search.caseId !== origin.case_id) searchMismatches.push('目标样例用例')
  if (search?.rowId !== undefined && search.rowId !== origin.row_id) searchMismatches.push('目标样例')
  if (searchMismatches.length > 0) {
    return `预填参数与服务器原问题条件不一致（${searchMismatches.join('、')}），请返回重新选择。`
  }
  return null
}

export function verifiedFixBuildIds(finding: Finding): string[] {
  const originBuildId = finding.origin.build_id
  const ids: string[] = []
  for (const retest of finding.retests) {
    if (retest.state !== 'PARTIAL_NOT_REPRODUCED') continue
    if (retest.build_id === originBuildId) continue
    if (!ids.includes(retest.build_id)) ids.push(retest.build_id)
  }
  return ids
}

export function originalBuildLabel(finding: Finding): string {
  const origin = finding.origin
  return `${origin.build}（${origin.build_id}）`
}

export function buildOptionText(
  item: BuildOption,
  finding: Finding | null,
  verifiedFixIds: string[],
): string {
  const base = `${item.build}${item.commit ? `（${item.commit}）` : ''}`
  if (!finding) return base
  if (item.id === finding.origin.build_id) return `${base} · 原被测版本（原版复现）`
  if (verifiedFixIds.includes(item.id)) return `${base} · 已验证修复版本`
  return `${base} · 修复候选版本`
}

const associationFailures = new Map<string, string>()

function associationKey(findingId: string, runId: string): string {
  return `${findingId}:${runId}`
}

export function rememberAssociationFailure(findingId: string, runId: string, error: unknown): void {
  associationFailures.set(associationKey(findingId, runId), formatApiError(error))
}

export function readAssociationFailure(findingId: string, runId: string): string | null {
  return associationFailures.get(associationKey(findingId, runId)) ?? null
}

export function clearAssociationFailure(findingId: string, runId: string): void {
  associationFailures.delete(associationKey(findingId, runId))
}

export async function ensureRetestAssociation(
  findingId: string,
  runId: string,
): Promise<{ finding: Finding; retest: FindingRetest; alreadyLinked: boolean }> {
  const finding = await unwrap(
    await api.GET('/api/v1/findings/{finding_id}', {
      params: { path: { finding_id: findingId } },
    }),
  )
  const existing = finding.retests.find((retest) => retest.run_id === runId)
  if (existing) return { finding, retest: existing, alreadyLinked: true }
  const retest = await unwrap(
    await api.POST('/api/v1/findings/{finding_id}/retests', {
      params: { path: { finding_id: findingId } },
      body: { run_id: runId },
    }),
  )
  return { finding, retest, alreadyLinked: false }
}

const findingStateMeta: Record<FindingState, BadgeMeta> = {
  OPEN: { label: '待复验', variant: 'secondary' },
  STILL_REPRODUCING: { label: '目标样例仍失败', variant: 'destructive' },
  INSUFFICIENT_EVIDENCE: { label: '证据不足', variant: 'warning' },
  PARTIAL_NOT_REPRODUCED: { label: '局部通过，待全量', variant: 'warning' },
  FULL_VERIFIED: { label: '目标样例在全量中通过', variant: 'success' },
}

function formatValue(value: unknown): string {
  if (value === undefined) return '—'
  if (value === null) return 'null'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `key-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function FindingCreateForm({
  runId,
  trialId,
  checkId,
  onCreated,
}: {
  runId: string
  trialId: string
  checkId: string
  onCreated?: () => void
}) {
  const queryClient = useQueryClient()
  const [title, setTitle] = useState(`检查项 ${checkId} 失败`)
  const [reviewNote, setReviewNote] = useState('')
  const [assignee, setAssignee] = useState('')
  const keyRef = useRef(newIdempotencyKey())
  const [created, setCreated] = useState<string | null>(null)
  const mutation = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST('/api/v1/findings', {
          params: { header: { 'Idempotency-Key': keyRef.current } },
          body: {
            run_id: runId,
            trial_id: trialId,
            check_id: checkId,
            title,
            review_note: reviewNote,
            assignee: assignee.trim() ? assignee : null,
          },
        }),
      ),
    onSuccess: (finding) => {
      setCreated(finding.id)
      void queryClient.invalidateQueries({ queryKey: ['findings'] })
      onCreated?.()
    },
  })

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!title.trim()) return
    mutation.mutate()
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="flex flex-col gap-4 rounded-lg border bg-background p-4"
    >
      <div className="text-sm font-medium">从失败检查项建立测试问题</div>
      <FieldGroup className="grid gap-4 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={`finding-title-${checkId}`}>测试问题标题</FieldLabel>
          <Input
            id={`finding-title-${checkId}`}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            required
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`finding-assignee-${checkId}`}>负责人（可选）</FieldLabel>
          <Input
            id={`finding-assignee-${checkId}`}
            value={assignee}
            onChange={(event) => setAssignee(event.target.value)}
            placeholder="例如：研发甲"
          />
        </Field>
        <Field className="sm:col-span-2">
          <FieldLabel htmlFor={`finding-note-${checkId}`}>复核说明</FieldLabel>
          <Textarea
            id={`finding-note-${checkId}`}
            value={reviewNote}
            onChange={(event) => setReviewNote(event.target.value)}
            placeholder="说明首次失败现象与修复后需要复验的范围"
            className="min-h-20"
          />
        </Field>
      </FieldGroup>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={mutation.isPending}>
          {mutation.isPending && <Spinner data-icon="inline-start" />}
          保存测试问题
        </Button>
        {created && <span className="text-xs text-success">已建立测试问题 {shortId(created)}</span>}
      </div>
      <FieldError>{mutation.isError ? formatApiError(mutation.error) : null}</FieldError>
    </form>
  )
}

function rawInputValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function checkOpLabel(op: string): string {
  if (op === 'eq') return '等于'
  if (op === 'gte') return '至少'
  if (op === 'lte') return '至多'
  return '评分'
}

function expectedText(expected: unknown): string {
  if (
    expected !== null &&
    typeof expected === 'object' &&
    !Array.isArray(expected) &&
    typeof (expected as { $?: unknown }).$ === 'string'
  ) {
    const ref = (expected as { $: string }).$
    return ref.startsWith('row.') ? `样例字段“${columnLabel(ref.slice(4))}”` : ref
  }
  return formatValue(expected)
}

export function RegressionCollectForm({
  origin,
  onClose,
}: {
  origin: RegressionOrigin
  onClose?: () => void
}) {
  const queryClient = useQueryClient()
  const [targetChoice, setTargetChoice] = useState<string>('new')
  const [variantEnabled, setVariantEnabled] = useState(false)
  const [variantRowId, setVariantRowId] = useState('')
  const [variantInputs, setVariantInputs] = useState<Record<string, string> | null>(null)
  const [saved, setSaved] = useState<{
    draftId: string
    targetSuiteId: string
    revision: number
  } | null>(null)
  const [saveConflict, setSaveConflict] = useState<string | null>(null)
  const savingRef = useRef(false)

  const frozenQuery = useQuery({
    queryKey: ['suites', origin.suite_id, 'versions', origin.suite_version],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/suites/{suite_id}/versions/{version}', {
          params: {
            path: { suite_id: origin.suite_id, version: origin.suite_version },
          },
        }),
      ),
    retry: false,
  })

  const draftsQuery = useQuery({
    queryKey: ['suite-drafts', { target: origin.suite_id, kind: 'manual', collect: true }],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/suite-drafts', {
          params: {
            query: {
              kind: 'manual',
              target_suite_id: origin.suite_id,
              limit: 100,
            },
          },
        }),
      ),
    retry: false,
  })

  const existingDrafts = useMemo(
    () =>
      (draftsQuery.data?.items ?? []).filter(
        (item): item is ManualSuiteDraft =>
          item.kind === 'manual' &&
          item.published === null &&
          item.target_suite_id === origin.suite_id,
      ),
    [draftsQuery.data, origin.suite_id],
  )

  const candidateState = useMemo(() => {
    if (!frozenQuery.data) return null
    try {
      return { candidate: buildRegressionCandidate({ frozen: frozenQuery.data, origin }) }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }, [frozenQuery.data, origin])
  const candidate = candidateState && 'candidate' in candidateState ? candidateState.candidate : null

  const selectedDraft =
    targetChoice === 'new'
      ? null
      : existingDrafts.find((draft) => draft.id === targetChoice) ?? null
  const missingTarget =
    targetChoice !== 'new' && draftsQuery.data !== undefined && selectedDraft === null

  const target = useMemo(() => {
    if (targetChoice === 'new') return { kind: 'new' as const }
    if (!selectedDraft) return null
    return { kind: 'existing' as const, draft: selectedDraft }
  }, [targetChoice, selectedDraft])

  const variantConversion = useMemo(() => {
    if (!candidate || !variantEnabled || variantInputs === null) {
      return { values: undefined as Record<string, unknown> | undefined, issues: [] as Array<{ key: string; message: string }> }
    }
    const values: Record<string, unknown> = {}
    const issues: Array<{ key: string; message: string }> = []
    for (const column of candidate.columns) {
      const raw = variantInputs[column.key] ?? rawInputValue(candidate.rowValues[column.key])
      if (column.type === 'int') {
        const trimmed = raw.trim()
        if (!/^-?\d+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
          issues.push({ key: column.key, message: '请输入整数' })
          values[column.key] = raw
        } else {
          values[column.key] = Number(trimmed)
        }
      } else if (column.type === 'bool') {
        if (raw !== 'true' && raw !== 'false') {
          issues.push({ key: column.key, message: '请选择是或否' })
          values[column.key] = raw
        } else {
          values[column.key] = raw === 'true'
        }
      } else {
        values[column.key] = raw
      }
    }
    return { values, issues }
  }, [candidate, variantEnabled, variantInputs])

  const preview = useMemo(() => {
    if (!candidate || !target) return null
    return previewRegressionCollection({
      candidate,
      target,
      ...(variantEnabled
        ? {
            variant: {
              enabled: true,
              rowId: variantRowId,
              values: variantConversion.values,
            },
          }
        : {}),
    })
  }, [candidate, target, variantEnabled, variantRowId, variantConversion.values])

  const canCommit =
    preview?.canCommit === true &&
    variantConversion.issues.length === 0 &&
    saved === null &&
    saveConflict === null

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!preview || !preview.canCommit || variantConversion.issues.length > 0) {
        throw new Error('当前预览不可保存')
      }
      if (preview.createPayload) {
        return unwrap(
          await api.POST('/api/v1/suite-drafts', { body: preview.createPayload }),
        )
      }
      if (preview.updatePayload && targetChoice !== 'new') {
        return unwrap(
          await api.PUT('/api/v1/suite-drafts/{draft_id}', {
            params: { path: { draft_id: targetChoice } },
            body: preview.updatePayload,
          }),
        )
      }
      throw new Error('缺少可保存的草稿内容')
    },
    onSuccess: (draft) => {
      setSaveConflict(null)
      setSaved({
        draftId: draft.id,
        targetSuiteId: draft.target_suite_id,
        revision: draft.revision,
      })
      void queryClient.invalidateQueries({ queryKey: ['suite-drafts'] })
    },
    onError: (error) => {
      if (isApiError(error) && error.code === 'REVISION_CONFLICT') {
        setSaveConflict('草稿已被更新，请重新核对；当前预览已保留。')
        return
      }
    },
    onSettled: () => {
      savingRef.current = false
    },
  })

  function resetSaveFeedback() {
    setSaveConflict(null)
    setSaved(null)
    saveMutation.reset()
  }

  function changeTarget(next: string) {
    resetSaveFeedback()
    setTargetChoice(next)
  }

  function beginVariant() {
    if (!candidate) return
    resetSaveFeedback()
    const initial: Record<string, string> = {}
    for (const column of candidate.columns) {
      initial[column.key] = rawInputValue(candidate.rowValues[column.key])
    }
    setVariantInputs(initial)
    setVariantRowId('')
    setVariantEnabled(true)
  }

  function cancelVariant() {
    setVariantEnabled(false)
    setVariantInputs(null)
    setVariantRowId('')
  }

  async function handleRecheck() {
    saveMutation.reset()
    setSaveConflict(null)
    await draftsQuery.refetch()
  }

  const originHeadingId = `collect-regression-${origin.trial_id}-${origin.check_id}`
  const nonConflictError =
    saveMutation.isError &&
    !saveConflict &&
    !(isApiError(saveMutation.error) && saveMutation.error.code === 'REVISION_CONFLICT')

  return (
    <section
      aria-label="收录为回归用例"
      aria-labelledby={originHeadingId}
      className="flex flex-col gap-4 rounded-lg border bg-background p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-col gap-1">
          <div id={originHeadingId} className="text-sm font-medium">收录为回归用例</div>
          <p className="text-xs text-muted-foreground">
            按原运行与样例测试读取冻结的测试集版本，不使用最新版；仅确认后写入草稿，不修改原报告、原测试问题、复验状态或已发布版本，也不自动发布、执行或送模型。
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {candidate && (
            <Button variant="outline" size="sm" asChild>
              <a href={candidate.retestLink}>复测原版本（v{candidate.suiteVersion}）</a>
            </Button>
          )}
          {onClose && (
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              取消
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span>
          原运行 <span className="font-mono">{origin.run_id}</span>
        </span>
        <span>
          样例测试 <span className="font-mono">{origin.trial_id}</span>
        </span>
        {origin.finding_id && (
          <span>
            测试问题 <span className="font-mono">{origin.finding_id}</span>
          </span>
        )}
        <span>
          目标检查项 <span className="font-mono">{origin.check_id}</span>
        </span>
        <span>
          原测试集版本 <span className="font-mono">{origin.suite_id}</span> v{origin.suite_version}
        </span>
      </div>

      {frozenQuery.isPending && <LoadingState label="加载原测试集版本…" />}
      {frozenQuery.isError && (
        <ErrorAlert
          action={
            <Button variant="outline" size="sm" onClick={() => void frozenQuery.refetch()}>
              重试
            </Button>
          }
        >
          加载原测试集版本失败：{formatApiError(frozenQuery.error)}
        </ErrorAlert>
      )}
      {candidateState && 'error' in candidateState && (
        <ErrorAlert>{candidateState.error}</ErrorAlert>
      )}

      {candidate && (
        <>
          <section className="flex flex-col gap-2">
            <div className="text-sm font-medium">原始输入</div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>字段</TableHead>
                  <TableHead>原始值</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {candidate.columns.map((column) => (
                  <TableRow key={column.key}>
                    <TableCell>
                      {columnLabel(column.key)}{' '}
                      <span className="font-mono text-xs text-muted-foreground">{column.key}</span>
                    </TableCell>
                    <TableCell className="font-mono text-xs whitespace-normal break-all">
                      {formatValue(candidate.rowValues[column.key])}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </section>

          <section className="flex flex-col gap-2">
            <div className="text-sm font-medium">独立预期与检查项</div>
            <ul className="flex flex-col gap-1">
              {candidate.checks.map((check) => {
                const isTarget = check.id === candidate.targetCheckId
                const hasExpected = 'expected' in check
                const block = 'block' in check ? (check.block ? '关键项' : '非关键项') : ''
                const windowDependency =
                  'depends_on_window' in check && check.depends_on_window === true
                    ? '依赖完整观察窗口'
                    : 'depends_on_window' in check && check.depends_on_window === false
                      ? '不要求完整观察窗口'
                      : '未声明观察窗口依赖'
                return (
                  <li
                    key={check.id}
                    className="flex flex-wrap items-center gap-2 rounded-md border px-2 py-1 text-xs"
                  >
                    {isTarget && (
                      <span className="font-medium text-primary">目标检查项</span>
                    )}
                    <span className="font-mono">{check.id}</span>
                    <span>
                      {check.actual} {checkOpLabel(check.op)}{' '}
                      {hasExpected ? expectedText(check.expected) : ''}
                    </span>
                    <span className="text-muted-foreground">
                      {block}
                      {block ? ' · ' : ''}
                      {windowDependency}
                    </span>
                  </li>
                )
              })}
            </ul>
          </section>

          <Field>
            <FieldLabel htmlFor={`collect-target-${origin.trial_id}-${origin.check_id}`}>
              目标草稿
            </FieldLabel>
            <NativeSelect
              id={`collect-target-${origin.trial_id}-${origin.check_id}`}
              value={targetChoice}
              onChange={(event) => changeTarget(event.target.value)}
            >
              <NativeSelectOption value="new">
                新建回归草稿（基准 v{candidate.suiteVersion}）
              </NativeSelectOption>
              {existingDrafts.map((draft) => (
                <NativeSelectOption key={draft.id} value={draft.id}>
                  已有草稿 {draft.id}（r{draft.revision}，基准 v{draft.base_version}）
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <FieldDescription>
              只列出同一测试集尚未发布的已有回归草稿；来源或执行方式不兼容时会提示另建草稿。
            </FieldDescription>
          </Field>
          {draftsQuery.isError && (
            <ErrorAlert
              action={
                <Button variant="outline" size="sm" onClick={() => void draftsQuery.refetch()}>
                  重试
                </Button>
              }
            >
              加载已有草稿失败：{formatApiError(draftsQuery.error)}
            </ErrorAlert>
          )}
          {missingTarget && (
            <Alert variant="destructive">
              <AlertTitle>目标草稿已不可用</AlertTitle>
              <AlertDescription>目标草稿可能已发布、被删除或列表已更新，请重新选择目标草稿。</AlertDescription>
            </Alert>
          )}

          {preview?.status === 'blocked' && (
            <Alert variant="destructive">
              <AlertTitle>当前来源不能复制到手工草稿</AlertTitle>
              <AlertDescription>
                <p>{preview.blockedReason}</p>
                <div className="flex flex-wrap gap-2">
                  {preview.explorationLink && (
                    <Button variant="outline" size="sm" asChild>
                      <a href={preview.explorationLink}>返回探索复核</a>
                    </Button>
                  )}
                </div>
              </AlertDescription>
            </Alert>
          )}
          {preview?.status === 'incompatible' && (
            <Alert variant="destructive">
              <AlertTitle>目标草稿不兼容</AlertTitle>
              <AlertDescription>
                <p>{preview.incompatibility}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => changeTarget('new')}
                >
                  改为新建草稿
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {preview?.status === 'duplicate' && (
            <Alert>
              <AlertTitle>已收录</AlertTitle>
              <AlertDescription>
                <p>{preview.conflicts[0] ?? '相同输入、规则和取证已存在。'}</p>
                <p>可直接使用上方“复测原版本”，或修改成新样例后收录到草稿。</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={beginVariant}
                >
                  修改为新样例
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {preview?.status === 'collectable' && (
            <Alert>
              <AlertTitle>收录预览</AlertTitle>
              <AlertDescription>
                <p>目标：{preview.targetLabel}</p>
                <p>
                  将写入用例 {preview.resolvedCaseId} 的样例 {preview.resolvedRowId}
                  {preview.variant ? '（新样例）' : ''}；保留该用例全部检查、必要步骤或来源、参数引用与窗口依赖，不复制其他样例、实际值、证据、附件或登录数据。
                </p>
                <p>
                  草稿级来源回链记录原运行 {preview.sourceLink.run_id}、样例测试{' '}
                  {preview.sourceLink.trial_id}
                  {preview.sourceLink.finding_id ? `、测试问题 ${preview.sourceLink.finding_id}` : ''}
                  、检查项 {preview.sourceLink.check_id}；该链接不是探索复核 source，也不等于复验关系。
                </p>
              </AlertDescription>
            </Alert>
          )}

          {variantEnabled && candidate && preview && (
            <FieldGroup className="grid gap-3 rounded-md border bg-muted/20 p-3 sm:grid-cols-2">
              <Field className="sm:col-span-2">
                <FieldLabel htmlFor={`collect-row-id-${origin.trial_id}-${origin.check_id}`}>
                  新样例编号
                </FieldLabel>
                <Input
                  id={`collect-row-id-${origin.trial_id}-${origin.check_id}`}
                  value={variantRowId || preview.resolvedRowId}
                  onChange={(event) => {
                    setVariantRowId(event.target.value)
                    saveMutation.reset()
                  }}
                  autoComplete="off"
                />
                <FieldDescription>
                  编号冲突时自动使用稳定编号，用例内的样例字段引用保持不变。
                </FieldDescription>
              </Field>
              {candidate.columns.map((column) => {
                const inputId = `collect-variant-${origin.trial_id}-${origin.check_id}-${column.key}`
                const issue = variantConversion.issues.find((item) => item.key === column.key)
                const raw =
                  variantInputs?.[column.key] ?? rawInputValue(candidate.rowValues[column.key])
                return (
                  <Field key={column.key} data-invalid={issue ? true : undefined}>
                    <FieldLabel htmlFor={inputId}>{columnLabel(column.key)}</FieldLabel>
                    {column.type === 'bool' ? (
                      <NativeSelect
                        id={inputId}
                        value={raw}
                        onChange={(event) => {
                          setVariantInputs((current) => ({
                            ...(current ?? {}),
                            [column.key]: event.target.value,
                          }))
                          saveMutation.reset()
                        }}
                      >
                        <NativeSelectOption value="true">是</NativeSelectOption>
                        <NativeSelectOption value="false">否</NativeSelectOption>
                      </NativeSelect>
                    ) : (
                      <Input
                        id={inputId}
                        inputMode={column.type === 'int' ? 'numeric' : undefined}
                        value={raw}
                        onChange={(event) => {
                          setVariantInputs((current) => ({
                            ...(current ?? {}),
                            [column.key]: event.target.value,
                          }))
                          saveMutation.reset()
                        }}
                        autoComplete="off"
                      />
                    )}
                    <FieldError>{issue?.message}</FieldError>
                  </Field>
                )
              })}
              <div className="sm:col-span-2">
                <Button type="button" variant="ghost" size="sm" onClick={cancelVariant}>
                  恢复原样
                </Button>
              </div>
            </FieldGroup>
          )}

          {preview &&
            preview.status !== 'duplicate' &&
            preview.status !== 'blocked' &&
            preview.status !== 'incompatible' &&
            preview.conflicts.length > 0 && (
              <Alert>
                <AlertTitle>编号与引用处理</AlertTitle>
                <AlertDescription>
                  <ul className="list-disc pl-5 text-xs">
                    {preview.conflicts.map((message) => (
                      <li key={message}>{message}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}

          {saveConflict && (
            <Alert variant="destructive">
              <AlertTitle>目标草稿已有新修订</AlertTitle>
              <AlertDescription>
                <p>{saveConflict}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleRecheck()}
                >
                  重新核对
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {nonConflictError && (
            <ErrorAlert>保存草稿失败：{formatApiError(saveMutation.error)}</ErrorAlert>
          )}
          {saved && (
            <Alert>
              <AlertTitle>已收录到回归草稿</AlertTitle>
              <AlertDescription>
                <p>
                  草稿 <span className="font-mono">{saved.draftId}</span>（修订 r{saved.revision}）
                  已保存；尚未发布、执行或送模型，原报告、问题、复验状态与已发布版本保持不变。
                </p>
                <Button variant="outline" size="sm" asChild>
                  <a href={`/suites/${encodeURIComponent(saved.targetSuiteId)}#suite-draft-list`}>
                    继续编辑回归草稿
                  </a>
                </Button>
              </AlertDescription>
            </Alert>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              disabled={!canCommit || saveMutation.isPending}
              onClick={() => {
                if (!canCommit || savingRef.current) return
                savingRef.current = true
                saveMutation.mutate()
              }}
            >
              {saveMutation.isPending && <Spinner data-icon="inline-start" />}
              确认收录到草稿
            </Button>
            <span className="text-xs text-muted-foreground">
              仅确认后保存草稿；打开来源、取消或完成收录不会修改原报告、原问题、复验状态或已发布版本。
            </span>
          </div>
        </>
      )}
    </section>
  )
}

export function FindingPanel({ run }: { run: Run }) {
  const query = useQuery({
    queryKey: ['findings', run.id],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/findings', {
          params: { query: { run_id: run.id, limit: 50 } },
        }),
      ),
    refetchInterval: 5_000,
    refetchIntervalInBackground: true,
  })

  return (
    <Card>
      <CardHeader>
        <CardTitle>测试问题与复验</CardTitle>
        <CardDescription>
          从原失败与关联运行反查测试问题，一处回看原始证据、复验取证、派生状态与全量发布检查；旧运行、报告与发布检查保持只读。
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {query.isPending && <LoadingState label="加载测试问题…" />}
        {query.isError && (
          <ErrorAlert
            action={
              <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
                重试
              </Button>
            }
          >
            加载测试问题失败：{formatApiError(query.error)}
          </ErrorAlert>
        )}
        {query.data && query.data.items.length === 0 && (
          <EmptyState
            compact
            title="本次运行尚未建立测试问题"
            description="在已生成单次报告的运行的失败检查项旁点击“建立测试问题”，之后可在此关联复测运行。"
          />
        )}
        {query.data?.items.map((finding) => (
          <FindingCard key={finding.id} finding={finding} />
        ))}
      </CardContent>
    </Card>
  )
}

function EvidenceEntries({ origin }: { origin: FindingOrigin }) {
  return (
    <div className="flex flex-col gap-2 text-xs">
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <span>
          来源 <span className="font-mono">{origin.source_id ?? '—'}</span>
        </span>
        <span>
          证据来源 <span className="font-mono">{origin.sources.join('、') || '无'}</span>
        </span>
        <span>
          附件 <span className="font-mono">{origin.artifact_ids.join('、') || '无'}</span>
        </span>
      </div>
      {origin.evidence.length > 0 && (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>来源</TableHead>
              <TableHead>步骤</TableHead>
              <TableHead>业务对象</TableHead>
              <TableHead>采集时间</TableHead>
              <TableHead>事实</TableHead>
              <TableHead>缺证原因</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {origin.evidence.map((entry, index) => (
              <TableRow key={`${entry.source}:${entry.step}:${index}`}>
                <TableCell className="font-mono">{entry.source}</TableCell>
                <TableCell>{entry.step}</TableCell>
                <TableCell className="whitespace-normal break-all">{entry.object}</TableCell>
                <TableCell>{formatMs(entry.observed_at_ms)}</TableCell>
                <TableCell className="font-mono whitespace-normal break-all">
                  {formatValue(entry.facts)}
                </TableCell>
                <TableCell className="whitespace-normal">{entry.missing_reason ?? '—'}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  )
}

function FindingCard({ finding }: { finding: Finding }) {
  const queryClient = useQueryClient()
  const [runId, setRunId] = useState('')
  const [collectOpen, setCollectOpen] = useState(false)
  const origin = finding.origin
  const collectOrigin: RegressionOrigin = {
    run_id: origin.run_id,
    trial_id: origin.trial_id,
    finding_id: finding.id,
    check_id: origin.check_id,
    case_id: origin.case_id,
    row_id: origin.row_id,
    suite_id: origin.suite_id,
    suite_version: origin.suite_version,
    rep: origin.rep,
    system_id: origin.system_id,
    build_id: origin.build_id,
    repeats: origin.repeats,
    source_kind: origin.source,
  }
  const associate = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST('/api/v1/findings/{finding_id}/retests', {
          params: { path: { finding_id: finding.id } },
          body: { run_id: runId.trim() },
        }),
      ),
    onSuccess: () => {
      setRunId('')
      void queryClient.invalidateQueries({ queryKey: ['findings'] })
    },
  })

  function handleAssociate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!runId.trim()) return
    associate.mutate()
  }

  const localSearch = { findingId: finding.id, selectionKind: 'selected' as const }
  const fullSearch = { findingId: finding.id, selectionKind: 'all' as const }
  const retestTarget = origin.source === 'imported' ? '/runs/import' : '/runs'

  return (
    <div className="flex flex-col gap-4 rounded-lg border p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{finding.title}</span>
            <StatusBadge meta={findingStateMeta} code={finding.state} />
            <span className="font-mono text-xs text-muted-foreground">{finding.id}</span>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span>负责人：{finding.assignee ?? '未指定'}</span>
            <span>建立时间：{formatMs(finding.created_ms)}</span>
          </div>
          {finding.review_note && <p className="text-sm">{finding.review_note}</p>}
        </div>
      </div>

      <section className="flex flex-col gap-3 rounded-md border bg-muted/20 p-3">
        <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
          <span>原始失败证据</span>
          <RunLink runId={origin.run_id} short />
          <span className="font-mono text-xs">{origin.trial_id}</span>
          <span className="font-mono text-xs">
            {origin.case_id}/{origin.row_id}#{origin.rep}
          </span>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
          <span>被测对象 {origin.system_id}</span>
          <span>
            测试集 {origin.suite_id} · 测试集版本 v{origin.suite_version}
          </span>
          <span>被测版本 {origin.build}</span>
          <span>
            运行来源{' '}
            {origin.source === 'imported'
              ? `导入评测（${origin.source_label ?? ''}）`
              : '平台执行'}
          </span>
          {origin.source === 'live' && typeof origin.conditions.execution_mode === 'string' && (
            <span>
              执行方式{' '}
              {executionModeLabel(origin.conditions.execution_mode as ExecutionMode)}
            </span>
          )}
          <span>重复次数 {origin.repeats} 次</span>
          <span>原始单次结论 {origin.gate_decision ?? '—'}</span>
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>检查项</TableHead>
              <TableHead>结果</TableHead>
              <TableHead>实际</TableHead>
              <TableHead>预期</TableHead>
              <TableHead>关键检查项</TableHead>
              <TableHead>原因</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow>
              <TableCell className="font-mono text-xs">{origin.check.id}</TableCell>
              <TableCell>
                <StatusBadge meta={checkStatusMeta} code={origin.check.status} />
              </TableCell>
              <TableCell className="font-mono text-xs">{formatValue(origin.check.actual)}</TableCell>
              <TableCell className="font-mono text-xs">
                {formatValue(origin.check.expected)}
              </TableCell>
              <TableCell>{origin.check.block ? '是' : '否'}</TableCell>
              <TableCell className="text-xs">{origin.check.reason ?? '—'}</TableCell>
            </TableRow>
          </TableBody>
        </Table>
        <EvidenceEntries origin={origin} />
      </section>

      <section className="flex flex-col gap-2">
        <div className="text-sm font-medium">仍需完成的动作</div>
        <ul className="list-disc pl-5 text-sm">
          {finding.next_actions.map((action) => (
            <li key={action}>{action}</li>
          ))}
        </ul>
      </section>

      {finding.full_gate && (
        <Alert>
          <AlertTitle className="flex flex-wrap items-center gap-2">
            <span>全量发布检查</span>
            <StatusBadge meta={decisionMeta} code={finding.full_gate.decision} />
            <RunLink runId={finding.full_gate.run_id} short />
          </AlertTitle>
          <AlertDescription>
            通过 {finding.full_gate.passed} / 失败 {finding.full_gate.failed} / 无法判定{' '}
            {finding.full_gate.unknown} / 关键项阻断 {finding.full_gate.blocked}。其他样例存在关键项阻断时仍以全量发布检查为准，单个测试问题解决不等于放行。
          </AlertDescription>
        </Alert>
      )}

      <section className="flex flex-col gap-2 rounded-md border border-dashed p-3">
        <div className="text-sm font-medium">发起复测（保留原条件，请选择修复后的被测版本）</div>
        <p className="text-xs text-muted-foreground">
          保留被测对象、测试集版本、目标样例、执行方式、重复次数 {origin.repeats} 次与可比执行条件；局部复测只选原目标样例，全量复测需显式发起。
        </p>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" asChild>
            <Link to={retestTarget} search={localSearch}>
              预填局部复测（目标样例）
            </Link>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link to={retestTarget} search={fullSearch}>
              预填全量复测
            </Link>
          </Button>
        </div>
      </section>

      <section className="flex flex-col gap-2 rounded-md border border-dashed p-3">
        <div className="text-sm font-medium">收录为回归用例</div>
        <p className="text-xs text-muted-foreground">
          按原运行冻结的测试集版本，把目标样例和规则带入新建回归草稿或兼容的已有草稿；原报告、问题、复验状态与已发布版本保持不变。
        </p>
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setCollectOpen((open) => !open)}
          >
            {collectOpen ? '收起收录回归用例' : '从测试问题收录回归用例'}
          </Button>
        </div>
        {collectOpen && (
          <RegressionCollectForm
            key={finding.id}
            origin={collectOrigin}
            onClose={() => setCollectOpen(false)}
          />
        )}
      </section>

      <section className="flex flex-col gap-2 rounded-md border border-dashed p-3">
        <div className="text-sm font-medium">关联复测运行</div>
        <form onSubmit={handleAssociate} className="flex flex-wrap items-end gap-2">
          <Field className="min-w-64 flex-1">
            <FieldLabel htmlFor={`finding-associate-${finding.id}`}>
              已创建的复测运行 ID
            </FieldLabel>
            <Input
              id={`finding-associate-${finding.id}`}
              value={runId}
              onChange={(event) => setRunId(event.target.value)}
              placeholder="run_..."
              autoComplete="off"
            />
            <FieldDescription>重复提交或失败重试不会重复关联同一次运行。</FieldDescription>
          </Field>
          <Button type="submit" size="sm" disabled={associate.isPending || !runId.trim()}>
            {associate.isPending && <Spinner data-icon="inline-start" />}
            关联运行
          </Button>
        </form>
        {associate.isError && (
          <FieldError>{formatApiError(associate.error)}</FieldError>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <div className="text-sm font-medium">
          问题复验记录（{finding.retests.length}）
        </div>
        {finding.retests.length === 0 ? (
          <p className="text-xs text-muted-foreground">尚未关联复测运行。</p>
        ) : (
          finding.retests.map((retest) => <RetestCard key={retest.id} retest={retest} />)
        )}
      </section>
    </div>
  )
}

function RetestCard({ retest }: { retest: FindingRetest }) {
  return (
    <div className="flex flex-col gap-3 rounded-md border p-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <RunLink runId={retest.run_id} short />
        <StatusBadge meta={findingStateMeta} code={retest.state} />
        <span className="text-xs">
          被测版本 {retest.build}
          {retest.build_commit ? `（${retest.build_commit}）` : ''}
        </span>
        <span className="text-xs">范围 {selectionKindLabels[retest.scope]}</span>
        <span className="text-xs">重复次数 {retest.repeats} 次</span>
        {retest.gate_decision && (
          <span className="flex items-center gap-1 text-xs">
            单次结论 <StatusBadge meta={decisionMeta} code={retest.gate_decision} />
          </span>
        )}
        <span className="text-xs text-muted-foreground">{formatMs(retest.created_ms)}</span>
      </div>
      <div className="@container">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>重复次数</TableHead>
              <TableHead>样例测试</TableHead>
              <TableHead>结果</TableHead>
              <TableHead>检查项</TableHead>
              <TableHead>来源与证据</TableHead>
              <TableHead>附件</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {retest.trials.map((trial) => (
              <TableRow key={trial.trial_id}>
                <TableCell className="tabular-nums">{trial.rep}</TableCell>
                <TableCell className="font-mono text-xs">{shortId(trial.trial_id)}</TableCell>
                <TableCell>
                  {trial.verdict ? (
                    <StatusBadge meta={verdictMeta} code={trial.verdict} />
                  ) : (
                    <span className="text-xs text-muted-foreground">未判定</span>
                  )}
                  {trial.reason && (
                    <span className="block text-xs text-muted-foreground">{trial.reason}</span>
                  )}
                </TableCell>
                <TableCell className="text-xs whitespace-normal">
                  {trial.checks.length === 0
                    ? '—'
                    : trial.checks.map((check) => (
                        <div key={check.id} className="flex flex-wrap items-center gap-1">
                          <span className="font-mono">{check.id}</span>
                          <StatusBadge meta={checkStatusMeta} code={check.status} />
                          <span className="font-mono">
                            {formatValue(check.actual)} / {formatValue(check.expected)}
                          </span>
                        </div>
                      ))}
                </TableCell>
                <TableCell className="text-xs whitespace-normal">
                  <div className="font-mono">
                    {trial.source_id ?? (trial.sources.join('、') || '无')}
                  </div>
                  {trial.evidence.map((entry, index) => (
                    <div key={`${entry.source}:${index}`} className="text-muted-foreground">
                      {entry.source} · {formatValue(entry.facts)}
                      {entry.missing_reason ? ` · ${entry.missing_reason}` : ''}
                    </div>
                  ))}
                </TableCell>
                <TableCell className="font-mono text-xs whitespace-normal">
                  {trial.artifact_ids.join('、') || '—'}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}
