import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { ErrorAlert, LoadingState } from '@/components/feedback'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'
import { newClientId } from '@/lib/ids'
import {
  adoptSelectedCandidates,
  applySelectedCheckSuggestions,
  candidateNotesFromState,
  checkSuggestionApplicability,
  dedupeCandidates,
  describeSuggestedCheck,
  isSuggestionStale,
  parseCandidateGaps,
  reuseSuggestionRequestKey,
  shouldResetSuggestionKey,
  suggestionStatusLabel,
  toEditableCandidates,
  toEditableCheckSuggestions,
  updateCandidate,
  updateCheckSuggestion,
  updateCheckSuggestionExpected,
  type EditableCandidate,
  type EditableCheckSuggestion,
  type SuggestionRequestKey,
} from '@/lib/suite-suggestions.ts'
import {
  validateSuiteEditor,
  type SuiteEditorState,
} from '@/lib/suite-editor.ts'

type SuggestionRequest = components['schemas']['SuiteSuggestionRequest']

interface FlushedDraft {
  draftId: string
  revision: number
  baseVersion: number
}

export interface SuiteSuggestionPanelProps {
  suiteState: SuiteEditorState
  revision: number | null
  flushDraft: () => Promise<FlushedDraft>
  onAdopt: (next: SuiteEditorState) => void
  showCandidates?: boolean
  discoveryMode?: boolean
}

export function SuiteSuggestionPanel({
  suiteState,
  revision,
  flushDraft,
  onAdopt,
  showCandidates = true,
  discoveryMode = false,
}: SuiteSuggestionPanelProps) {
  const queryClient = useQueryClient()
  const [suggestionId, setSuggestionId] = useState<string | null>(null)
  const [requestedGoal, setRequestedGoal] = useState('')
  const [requestedRevision, setRequestedRevision] = useState<number | null>(null)
  const [candidates, setCandidates] = useState<EditableCandidate[]>([])
  const [loadedRequestId, setLoadedRequestId] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [staleReviewed, setStaleReviewed] = useState(false)
  const [adoptNotice, setAdoptNotice] = useState<string | null>(null)
  const keyRef = useRef<SuggestionRequestKey | null>(null)

  const suggestionQuery = useQuery({
    queryKey: ['suite-suggestion', suggestionId],
    queryFn: async () => {
      if (suggestionId === null) throw new Error('缺少生成请求编号')
      return await unwrap(
        await api.GET('/api/v1/suite-suggestions/{suggestion_id}', {
          params: { path: { suggestion_id: suggestionId } },
        }),
      )
    },
    enabled: suggestionId !== null,
    retry: false,
    refetchInterval: (query) => {
      const status = query.state.data?.status
      return status === 'QUEUED' || status === 'RUNNING' ? 400 : false
    },
  })
  const current: SuggestionRequest | null =
    suggestionQuery.data && suggestionQuery.data.id === suggestionId
      ? suggestionQuery.data
      : null

  useEffect(() => {
    if (
      current === null ||
      current.status !== 'COMPLETED' ||
      loadedRequestId === current.id
    ) {
      return
    }
    setCandidates(toEditableCandidates(current.candidates ?? []))
    setLoadedRequestId(current.id)
    setStaleReviewed(false)
    setAdoptNotice(null)
  }, [current, loadedRequestId])

  const notes = useMemo(() => candidateNotesFromState(suiteState), [suiteState])
  const validation = useMemo(() => validateSuiteEditor(suiteState), [suiteState])
  const stale =
    current !== null &&
    current.status === 'COMPLETED' &&
    candidates.length > 0 &&
    isSuggestionStale({
      requestGoal: requestedGoal,
      requestRevision: requestedRevision,
      currentGoal: suiteState.goal,
      currentRevision: revision,
    })
  const selectedCandidates = candidates.filter(
    (candidate) => candidate.selected && !candidate.rejected && candidate.duplicateOf === null,
  )
  const hasDuplicates = candidates.some((candidate) => candidate.duplicateOf !== null)
  const pending = current?.status === 'QUEUED' || current?.status === 'RUNNING'

  async function generate() {
    const goal = suiteState.goal.trim()
    if (!goal) {
      setSubmitError('请先填写业务目标，再请求生成候选用例')
      return
    }
    setSubmitting(true)
    setSubmitError(null)
    setAdoptNotice(null)
    setStaleReviewed(false)
    try {
      const saved = await flushDraft()
      const { key, next } = reuseSuggestionRequestKey(
        keyRef.current,
        { goal, draftId: saved.draftId, revision: saved.revision },
        () => newClientId('sugreq'),
      )
      keyRef.current = next
      const created = await unwrap(
        await api.POST('/api/v1/suite-suggestions', {
          body: {
            goal,
            draft_id: saved.draftId,
            draft_revision: saved.revision,
            mode: 'cases',
          },
          headers: { 'Idempotency-Key': key },
        }),
      )
      keyRef.current = null
      setSuggestionId(created.id)
      setRequestedGoal(goal)
      setRequestedRevision(created.draft_revision ?? saved.revision)
      setLoadedRequestId(null)
      setCandidates([])
      queryClient.setQueryData(['suite-suggestion', created.id], created)
    } catch (error) {
      if (shouldResetSuggestionKey(error)) keyRef.current = null
      setSubmitError(formatApiError(error))
    } finally {
      setSubmitting(false)
    }
  }

  function adopt() {
    if (stale && !staleReviewed) return
    const result = adoptSelectedCandidates(suiteState, candidates)
    if (result.adopted.length === 0) {
      setAdoptNotice(
        result.skippedDuplicate > 0
          ? '所选候选与当前草稿或已有候选重复，未重复写入草稿。'
          : '请先勾选要采纳的候选。',
      )
      return
    }
    onAdopt(result.state)
    setCandidates([])
    setAdoptNotice(
      `已采纳 ${result.adopted.length} 条候选到同一份草稿；预期与取证缺口已标记，补齐检查项并核对后才能发布。`,
    )
  }

  return (
    <div className="flex flex-col gap-3">
      {showCandidates && (
        <section className="flex flex-col gap-3 rounded-lg border bg-muted/20 p-3">
      <div className="flex flex-col gap-1">
        <h2 className="text-sm font-medium">AI 候选用例（可选）</h2>
        <p className="text-xs text-muted-foreground">
          只在明确点击后发送已脱敏的业务目标到兼容模型，不附带草稿样例、原始观测、截图、登录输入、凭据、历史记录或隐藏系统配置。模型建议只供审阅，不会自动写入草稿或发布；模型不可用时仍可手工完成。
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={submitting || pending || suiteState.goal.trim() === ''}
          onClick={() => void generate()}
        >
          {submitting || pending ? '生成候选用例中…' : suggestionId ? '重新生成候选用例' : '生成候选用例'}
        </Button>
        {current && (
          <Badge variant={current.status === 'FAILED' ? 'warning' : 'outline'}>
            {suggestionStatusLabel(current.status)}
          </Badge>
        )}
        {pending && <LoadingState label="正在生成候选用例，刷新只查询状态…" />}
      </div>

      {submitError && <ErrorAlert>请求生成候选用例失败：{submitError}</ErrorAlert>}

      {current?.status === 'FAILED' && (
        <ErrorAlert>
          候选用例生成失败：{current.error?.message ?? '生成失败，请重试'}（{current.error?.code ?? 'MODEL_ERROR'}）。模型不可用不影响手工编辑，可继续补齐并发布草稿。
        </ErrorAlert>
      )}

      {suggestionQuery.isError && current === null && (
        <ErrorAlert>查询候选用例失败：{formatApiError(suggestionQuery.error)}</ErrorAlert>
      )}

      {stale && (
        <Alert>
          <AlertTitle>草稿已变更，请重新核对</AlertTitle>
          <AlertDescription className="flex flex-col gap-2">
            <span>
              生成期间或生成后草稿已修改；迟到的候选不会覆盖当前编辑内容。请先核对场景、预期和取证缺口，再决定是否采纳。
            </span>
            <div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setStaleReviewed(true)}
              >
                {staleReviewed ? '已重新核对' : '我已重新核对'}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {candidates.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!hasDuplicates}
            onClick={() => setCandidates((items) => dedupeCandidates(items))}
          >
            去除重复项
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={
              submitting || selectedCandidates.length === 0 || (stale && !staleReviewed)
            }
            onClick={adopt}
          >
            采纳所选到草稿（{selectedCandidates.length}）
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              setCandidates([])
              setSuggestionId(null)
              setLoadedRequestId(null)
              setSubmitError(null)
              setAdoptNotice(null)
            }}
          >
            关闭候选预览
          </Button>
        </div>
      )}

      {adoptNotice && (
        <p className="text-xs text-muted-foreground" role="status">
          {adoptNotice}
        </p>
      )}

      {candidates.map((candidate, index) => {
        const label = `候选 ${index + 1}`
        return (
          <div
            key={candidate.id}
            className="flex flex-col gap-3 rounded-lg border bg-background p-3"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Checkbox
                aria-label={`选择${label}`}
                checked={candidate.selected && !candidate.rejected}
                disabled={candidate.rejected}
                onCheckedChange={(checked) =>
                  setCandidates((items) =>
                    updateCandidate(items, candidate.id, { selected: checked === true }),
                  )
                }
              />
              <span className="text-sm font-medium">{label}</span>
              {candidate.rejected && <Badge variant="outline">已拒绝</Badge>}
              {candidate.duplicateOf !== null && (
                <Badge variant="warning">重复覆盖，已默认取消勾选</Badge>
              )}
              <div className="ml-auto flex gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    setCandidates((items) =>
                      updateCandidate(items, candidate.id, {
                        rejected: !candidate.rejected,
                        selected: candidate.rejected,
                      }),
                    )
                  }
                >
                  {candidate.rejected ? '恢复' : '拒绝'}
                </Button>
              </div>
            </div>
            <FieldGroup className="gap-3">
              <Field>
                <FieldLabel htmlFor={`${candidate.id}-scenario`}>{label} 场景</FieldLabel>
                <Input
                  id={`${candidate.id}-scenario`}
                  aria-label={`${label} 场景`}
                  value={candidate.scenario}
                  disabled={candidate.rejected}
                  onChange={(event) =>
                    setCandidates((items) =>
                      updateCandidate(items, candidate.id, { scenario: event.target.value }),
                    )
                  }
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={`${candidate.id}-expected`}>{label} 建议预期</FieldLabel>
                <Textarea
                  id={`${candidate.id}-expected`}
                  aria-label={`${label} 建议预期`}
                  className="min-h-16"
                  value={candidate.expected}
                  disabled={candidate.rejected}
                  onChange={(event) =>
                    setCandidates((items) =>
                      updateCandidate(items, candidate.id, { expected: event.target.value }),
                    )
                  }
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={`${candidate.id}-evidence`}>{label} 建议取证</FieldLabel>
                <Textarea
                  id={`${candidate.id}-evidence`}
                  aria-label={`${label} 建议取证`}
                  className="min-h-16"
                  value={candidate.evidence}
                  disabled={candidate.rejected}
                  onChange={(event) =>
                    setCandidates((items) =>
                      updateCandidate(items, candidate.id, { evidence: event.target.value }),
                    )
                  }
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={`${candidate.id}-gaps`}>{label} 待补内容（每行一项）</FieldLabel>
                <Textarea
                  id={`${candidate.id}-gaps`}
                  aria-label={`${label} 待补内容`}
                  className="min-h-16"
                  value={candidate.gaps.join('\n')}
                  disabled={candidate.rejected}
                  onChange={(event) =>
                    setCandidates((items) =>
                      updateCandidate(items, candidate.id, {
                        gaps: parseCandidateGaps(event.target.value),
                      }),
                    )
                  }
                />
              </Field>
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium">输入</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={candidate.rejected || candidate.inputs.length >= 8}
                    onClick={() =>
                      setCandidates((items) =>
                        updateCandidate(items, candidate.id, {
                          inputs: [...candidate.inputs, { name: '', value: '' }],
                        }),
                      )
                    }
                  >
                    为{label}添加输入
                  </Button>
                </div>
                {candidate.inputs.map((input, inputIndex) => (
                  <div
                    key={`${candidate.id}-input-${inputIndex}`}
                    className="grid gap-2 md:grid-cols-[1fr_1fr_auto]"
                  >
                    <Field>
                      <FieldLabel htmlFor={`${candidate.id}-input-${inputIndex}-name`}>
                        {label} 输入 {inputIndex + 1} 名称
                      </FieldLabel>
                      <Input
                        id={`${candidate.id}-input-${inputIndex}-name`}
                        aria-label={`${label} 输入 ${inputIndex + 1} 名称`}
                        value={input.name}
                        disabled={candidate.rejected}
                        onChange={(event) =>
                          setCandidates((items) =>
                            updateCandidate(items, candidate.id, {
                              inputs: candidate.inputs.map((item, itemIndex) =>
                                itemIndex === inputIndex
                                  ? { ...item, name: event.target.value }
                                  : item,
                              ),
                            }),
                          )
                        }
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor={`${candidate.id}-input-${inputIndex}-value`}>
                        {label} 输入 {inputIndex + 1} 值
                      </FieldLabel>
                      <Input
                        id={`${candidate.id}-input-${inputIndex}-value`}
                        aria-label={`${label} 输入 ${inputIndex + 1} 值`}
                        value={input.value}
                        disabled={candidate.rejected}
                        onChange={(event) =>
                          setCandidates((items) =>
                            updateCandidate(items, candidate.id, {
                              inputs: candidate.inputs.map((item, itemIndex) =>
                                itemIndex === inputIndex
                                  ? { ...item, value: event.target.value }
                                  : item,
                              ),
                            }),
                          )
                        }
                      />
                    </Field>
                    <div className="flex items-end pb-1">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={candidate.rejected}
                        onClick={() =>
                          setCandidates((items) =>
                            updateCandidate(items, candidate.id, {
                              inputs: candidate.inputs.filter(
                                (_item, itemIndex) => itemIndex !== inputIndex,
                              ),
                            }),
                          )
                        }
                      >
                        移除{label}输入 {inputIndex + 1}
                      </Button>
                    </div>
                  </div>
                ))}
                {candidate.inputs.length === 0 && (
                  <FieldDescription>未提供输入样例，采纳后需人工补充。</FieldDescription>
                )}
              </div>
            </FieldGroup>
          </div>
        )
      })}

      {notes.length > 0 && (
        <div className="flex flex-col gap-2 rounded-lg border bg-background p-3">
          <div className="flex flex-col gap-1">
            <h3 className="text-sm font-medium">已采纳的 AI 建议与待补内容</h3>
            <p className="text-xs text-muted-foreground">
              这些建议尚未成为可发布规则；补齐取证来源、绑定检查项并核对预期后才可发布。刷新后可继续编辑。
            </p>
          </div>
          {notes.map(({ caseId, note }) => {
            const caseIndex = suiteState.cases.findIndex((item) => item.id === caseId)
            const caseIssues =
              caseIndex >= 0
                ? validation.issues.filter(
                    (issue) =>
                      issue.path === `cases.${caseIndex}` ||
                      issue.path.startsWith(`cases.${caseIndex}.`),
                  )
                : []
            return (
              <div key={caseId} className="flex flex-col gap-1 text-xs">
                <p className="font-medium">{note.scenario}</p>
                <p>建议预期：{note.expected || '（未填写）'}</p>
                <p>建议取证：{note.evidence || '（未填写）'}</p>
                {note.gaps.length > 0 && <p>待补内容：{note.gaps.join('；')}</p>}
                {caseIssues.length > 0 && (
                  <p className="text-muted-foreground">
                    当前缺口：{caseIssues.slice(0, 4).map((issue) => issue.message).join('；')}
                  </p>
                )}
                {note.gaps.length === 0 && caseIssues.length === 0 && (
                  <p className="text-muted-foreground">已无自动检查出的缺口，请人工核对后发布。</p>
                )}
              </div>
            )
          })}
        </div>
      )}
        </section>
      )}
      <CheckSuggestionSection
        suiteState={suiteState}
        revision={revision}
        flushDraft={flushDraft}
        onAdopt={onAdopt}
        discoveryMode={discoveryMode}
      />
    </div>
  )
}


function CheckSuggestionSection({
  suiteState,
  revision,
  flushDraft,
  onAdopt,
  discoveryMode,
}: {
  suiteState: SuiteEditorState
  revision: number | null
  flushDraft: () => Promise<FlushedDraft>
  onAdopt: (next: SuiteEditorState) => void
  discoveryMode: boolean
}) {
  const queryClient = useQueryClient()
  const [suggestionId, setSuggestionId] = useState<string | null>(null)
  const [requestedGoal, setRequestedGoal] = useState('')
  const [requestedRevision, setRequestedRevision] = useState<number | null>(null)
  const [items, setItems] = useState<EditableCheckSuggestion[]>([])
  const [guidance, setGuidance] = useState<string[]>([])
  const [loadedRequestId, setLoadedRequestId] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [staleReviewed, setStaleReviewed] = useState(false)
  const [adoptNotice, setAdoptNotice] = useState<string | null>(null)
  const keyRef = useRef<SuggestionRequestKey | null>(null)

  const suggestionQuery = useQuery({
    queryKey: ['suite-check-suggestion', suggestionId],
    queryFn: async () => {
      if (suggestionId === null) throw new Error('缺少生成请求编号')
      return await unwrap(
        await api.GET('/api/v1/suite-suggestions/{suggestion_id}', {
          params: { path: { suggestion_id: suggestionId } },
        }),
      )
    },
    enabled: suggestionId !== null,
    retry: false,
    refetchInterval: (query) => {
      const status = query.state.data?.status
      return status === 'QUEUED' || status === 'RUNNING' ? 400 : false
    },
  })
  const current: SuggestionRequest | null =
    suggestionQuery.data && suggestionQuery.data.id === suggestionId
      ? suggestionQuery.data
      : null

  useEffect(() => {
    if (current === null || current.status !== 'COMPLETED' || loadedRequestId === current.id) {
      return
    }
    setItems(toEditableCheckSuggestions(current.check_suggestions ?? []))
    setGuidance(current.guidance ?? [])
    setLoadedRequestId(current.id)
    setStaleReviewed(false)
    setAdoptNotice(null)
  }, [current, loadedRequestId])

  const stale =
    current !== null &&
    current.status === 'COMPLETED' &&
    (items.length > 0 || guidance.length > 0) &&
    isSuggestionStale({
      requestGoal: requestedGoal,
      requestRevision: requestedRevision,
      currentGoal: suiteState.goal,
      currentRevision: revision,
    })
  const selectedConfirmed = items.filter(
    (item) => item.selected && !item.rejected && item.confirmed,
  )
  const pending = current?.status === 'QUEUED' || current?.status === 'RUNNING'

  async function generate() {
    const goal = suiteState.goal.trim()
    if (!goal) {
      setSubmitError('请先填写业务目标，再请求建议检查项')
      return
    }
    setSubmitting(true)
    setSubmitError(null)
    setAdoptNotice(null)
    setStaleReviewed(false)
    try {
      const saved = await flushDraft()
      const { key, next } = reuseSuggestionRequestKey(
        keyRef.current,
        { goal, draftId: saved.draftId, revision: saved.revision },
        () => newClientId('chkreq'),
      )
      keyRef.current = next
      const created = await unwrap(
        await api.POST('/api/v1/suite-suggestions', {
          body: {
            goal,
            draft_id: saved.draftId,
            draft_revision: saved.revision,
            mode: 'checks',
          },
          headers: { 'Idempotency-Key': key },
        }),
      )
      keyRef.current = null
      setSuggestionId(created.id)
      setRequestedGoal(goal)
      setRequestedRevision(created.draft_revision ?? saved.revision)
      setLoadedRequestId(null)
      setItems([])
      setGuidance([])
      queryClient.setQueryData(['suite-check-suggestion', created.id], created)
    } catch (error) {
      if (shouldResetSuggestionKey(error)) keyRef.current = null
      setSubmitError(formatApiError(error))
    } finally {
      setSubmitting(false)
    }
  }

  function adopt() {
    if (stale && !staleReviewed) return
    const result = applySelectedCheckSuggestions(suiteState, items, discoveryMode)
    if (result.applied.length === 0) {
      setAdoptNotice(
        result.skippedUnconfirmed > 0
          ? '请先逐项确认预期值再采纳检查建议。'
          : result.skippedInvalid > 0
            ? '检查建议与当前草稿不一致，本次未写入草稿。'
            : '请先选择要采纳的检查建议。',
      )
      return
    }
    onAdopt(result.state)
    setItems([])
    setGuidance([])
    setAdoptNotice(
      `已采纳 ${result.applied.length} 项检查建议到同一份草稿；发布前可继续修改或撤销。${
        result.skippedInvalid > 0
          ? `另有 ${result.skippedInvalid} 项与当前草稿不一致，未写入草稿。`
          : ''
      }`,
    )
  }

  return (
    <section className="flex flex-col gap-3 rounded-lg border bg-muted/20 p-3">
      <div className="flex flex-col gap-1">
        <h2 className="text-sm font-medium">AI 取证与检查建议（可选）</h2>
        <p className="text-xs text-muted-foreground">
          只在明确点击后发送已脱敏的业务目标、当前草稿的字段元数据、步骤标识和待复用检查逻辑，不附带样例内容、原始观测、定位器、网址、登录输入、凭据或隐藏配置。模型只建议复用已有步骤与来源字段的检查项，不会自动削弱关键项、放宽观察窗口或把观察值当成预期；请逐项核对旧值、建议值、引用证据、业务含义与局限，并亲自确认预期值。模型不可用时仍可手工编辑和发布。
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={submitting || pending || suiteState.goal.trim() === ''}
          onClick={() => void generate()}
        >
          {submitting || pending ? '生成检查建议中…' : suggestionId ? '重新建议检查项' : '建议检查项'}
        </Button>
        {current && (
          <Badge variant={current.status === 'FAILED' ? 'warning' : 'outline'}>
            {suggestionStatusLabel(current.status)}
          </Badge>
        )}
        {pending && <LoadingState label="正在生成检查建议，刷新只查询状态…" />}
      </div>

      {submitError && <ErrorAlert>请求检查建议失败：{submitError}</ErrorAlert>}

      {current?.status === 'FAILED' && (
        <ErrorAlert>
          检查建议生成失败：{current.error?.message ?? '生成失败，请重试'}（
          {current.error?.code ?? 'MODEL_ERROR'}）。模型不可用不影响手工编辑，可继续补齐并发布草稿。
        </ErrorAlert>
      )}

      {suggestionQuery.isError && current === null && (
        <ErrorAlert>查询检查建议失败：{formatApiError(suggestionQuery.error)}</ErrorAlert>
      )}

      {stale && (
        <Alert>
          <AlertTitle>草稿已变更，请重新核对</AlertTitle>
          <AlertDescription className="flex flex-col gap-2">
            <span>
              生成期间或生成后草稿已修改；迟到的检查建议不会覆盖当前编辑内容。请重新核对引用、预期和零条判定后再决定是否采纳。
            </span>
            <div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setStaleReviewed(true)}
              >
                {staleReviewed ? '已重新核对' : '我已重新核对'}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {guidance.length > 0 && (
        <div className="flex flex-col gap-1 rounded-lg border bg-background p-3">
          <h3 className="text-sm font-medium">如何补齐取证路径</h3>
          <ul className="list-disc pl-5 text-xs text-muted-foreground">
            {guidance.map((line, index) => (
              <li key={`${line}-${index}`}>{line}</li>
            ))}
          </ul>
        </div>
      )}

      {(items.length > 0 || guidance.length > 0) && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={
              submitting ||
              selectedConfirmed.length === 0 ||
              (stale && !staleReviewed)
            }
            onClick={adopt}
          >
            采纳所选检查项（{selectedConfirmed.length}）
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              setItems([])
              setGuidance([])
              setSuggestionId(null)
              setLoadedRequestId(null)
              setSubmitError(null)
              setAdoptNotice(null)
            }}
          >
            关闭检查建议
          </Button>
        </div>
      )}

      {adoptNotice && (
        <p className="text-xs text-muted-foreground" role="status">
          {adoptNotice}
        </p>
      )}

      {items.map((item, index) => {
        const label = `检查建议 ${index + 1}`
        const caseItem = suiteState.cases.find((candidate) => candidate.id === item.caseId)
        const cannotApply = item.rejected
          ? '已拒绝'
          : checkSuggestionApplicability(
              suiteState,
              { ...item, selected: true, rejected: false, confirmed: true },
              discoveryMode,
            )
        const rowColumns = caseItem?.columns ?? []
        const expectedSource = item.suggestedValue.expected_source
        return (
          <div key={item.id} className="flex flex-col gap-3 rounded-lg border bg-background p-3">
            <div className="flex flex-wrap items-center gap-2">
              <Checkbox
                aria-label={`选择${label}`}
                checked={item.selected && !item.rejected}
                disabled={item.rejected}
                onCheckedChange={(checked) =>
                  setItems((previous) =>
                    updateCheckSuggestion(previous, item.id, { selected: checked === true }),
                  )
                }
              />
              <span className="text-sm font-medium">{label}</span>
              <Badge variant="outline">{item.action === 'update' ? '修改检查项' : '新增检查项'}</Badge>
              <Badge variant="outline">{item.checkId}</Badge>
              {item.rejected && <Badge variant="outline">已拒绝</Badge>}
              <div className="ml-auto flex gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  aria-label={`${item.rejected ? '恢复' : '拒绝'}${label}`}
                  onClick={() =>
                    setItems((previous) =>
                      updateCheckSuggestion(previous, item.id, {
                        rejected: !item.rejected,
                        selected: item.rejected,
                      }),
                    )
                  }
                >
                  {item.rejected ? '恢复' : '拒绝'}
                </Button>
              </div>
            </div>
            <div className="flex flex-col gap-1 text-xs">
              <p>
                <span className="font-medium">旧值：</span>
                {item.oldValue
                  ? describeSuggestedCheck(item.oldValue)
                  : '无旧值（新增检查项）'}
              </p>
              <p>
                <span className="font-medium">建议值：</span>
                {describeSuggestedCheck(item.suggestedValue)}
              </p>
              <p>
                <span className="font-medium">引用证据：</span>
                {item.evidence.label}（{item.evidence.kind === 'source' ? '外部来源' : '步骤'}，
                <span className="font-mono">{item.evidence.path}</span>，{item.evidence.type}）
              </p>
              <p>
                <span className="font-medium">业务含义：</span>
                {item.businessMeaning}
              </p>
              <p>
                <span className="font-medium">局限：</span>
                {item.limits}
              </p>
              <p className="rounded-md border bg-muted/30 p-2 font-medium">
                零条判定：{item.zeroCount}
              </p>
              {item.gaps.length > 0 && (
                <p className="text-warning">待补内容：{item.gaps.join('；')}</p>
              )}
            </div>
            <FieldGroup className="gap-2">
              <Field>
                <FieldLabel htmlFor={`${item.id}-expected`}>{label} 预期值</FieldLabel>
                {expectedSource === 'row' ? (
                  <NativeSelect
                    id={`${item.id}-expected`}
                    aria-label={`${label} 预期值`}
                    value={item.suggestedValue.expected_row_key}
                    disabled={item.rejected}
                    onChange={(event) => {
                      const key = event.target.value
                      const column = rowColumns.find((candidate) => candidate.key === key)
                      setItems((previous) =>
                        updateCheckSuggestionExpected(previous, item.id, {
                          expected_source: 'row',
                          expected_row_key: key,
                          expected_type: column?.type ?? item.suggestedValue.expected_type,
                        }),
                      )
                    }}
                  >
                    <NativeSelectOption value="">请选择样例字段</NativeSelectOption>
                    {rowColumns.map((column) => (
                      <NativeSelectOption key={column.key} value={column.key}>
                        {column.key}（{column.type}）
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                ) : item.suggestedValue.expected_type === 'bool' && expectedSource !== 'unconfirmed' ? (
                  <NativeSelect
                    id={`${item.id}-expected`}
                    aria-label={`${label} 预期值`}
                    value={item.suggestedValue.expected_literal}
                    disabled={item.rejected}
                    onChange={(event) =>
                      setItems((previous) =>
                        updateCheckSuggestionExpected(previous, item.id, {
                          expected_source: 'literal',
                          expected_literal: event.target.value,
                        }),
                      )
                    }
                  >
                    <NativeSelectOption value="true">是（true）</NativeSelectOption>
                    <NativeSelectOption value="false">否（false）</NativeSelectOption>
                  </NativeSelect>
                ) : (
                  <Input
                    id={`${item.id}-expected`}
                    aria-label={`${label} 预期值`}
                    value={item.suggestedValue.expected_literal}
                    disabled={item.rejected}
                    autoComplete="off"
                    onChange={(event) =>
                      setItems((previous) =>
                        updateCheckSuggestionExpected(previous, item.id, {
                          expected_source: 'literal',
                          expected_literal: event.target.value,
                        }),
                      )
                    }
                  />
                )}
                <FieldDescription>
                  {expectedSource === 'unconfirmed'
                    ? '模型未确认预期；请填写你核实的预期值后勾选确认。'
                    : '请亲自核对该预期值，勾选确认后才可采纳。'}
                </FieldDescription>
              </Field>
              <div className="flex flex-wrap items-center gap-2">
                <Checkbox
                  aria-label={`确认${label} 预期值`}
                  checked={item.confirmed}
                  disabled={item.rejected || cannotApply !== null}
                  onCheckedChange={(checked) =>
                    setItems((previous) =>
                      updateCheckSuggestion(previous, item.id, { confirmed: checked === true }),
                    )
                  }
                />
                <span className="text-xs">我已确认{label} 的预期值</span>
                {!item.rejected && cannotApply !== null && (
                  <span className="text-xs text-destructive">{cannotApply}</span>
                )}
              </div>
            </FieldGroup>
          </div>
        )
      })}
    </section>
  )
}
