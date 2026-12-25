import type { components } from '@/api/schema'
import type { BadgeMeta } from '@/lib/run-status'

export type Exploration = components['schemas']['Exploration']
export type ExplorationArtifact = components['schemas']['ExplorationArtifact']
export type ExplorationListItem = components['schemas']['ExplorationListItem']
export type ExplorationRequest = components['schemas']['ExplorationRequest']
export type ExplorationRequestResult = components['schemas']['ExplorationRequestResult']
export type ExplorationRequestStatus = components['schemas']['ExplorationRequestStatus']
export type ExplorationStage = components['schemas']['ExplorationStage']
export type ExplorationAttention = components['schemas']['ExplorationAttention']
export type ExplorationInteractionIntent =
  components['schemas']['ExplorationInteractionIntent']
export type ExplorationExecution = components['schemas']['ExplorationExecution']
export type ExplorationExecutionState = components['schemas']['ExplorationExecutionState']
export type ExplorationTimelineEntry = components['schemas']['ExplorationTimelineEntry']
export type SafeAction = components['schemas']['SafeAction']
export type ExplorationReview = components['schemas']['ExplorationReview']
export type ReviewDecision = components['schemas']['ReviewDecision']
export type ExplorationReport = components['schemas']['ExplorationReport']
export type ExplorationConclusionStatus =
  components['schemas']['ExplorationConclusionStatus']
export type ExplorationCleanupStatus = components['schemas']['ExplorationCleanupStatus']
export type ExplorationAttachmentStatus =
  components['schemas']['ExplorationAttachmentStatus']
export type ExplorationReviewStatus = components['schemas']['ExplorationReviewStatus']
export type Evidence = components['schemas']['Evidence']
export type SuiteDefinition = components['schemas']['SuiteDefinition']
export type ExecutionBinding = components['schemas']['ExecutionBinding']

export const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
export const FACT_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

export function parseHttpUrl(value: string): URL | null {
  try {
    const parsed = new URL(value.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.host) return null
    if (parsed.username || parsed.password) return null
    return parsed
  } catch {
    return null
  }
}

export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `idem-${crypto.randomUUID()}`
  }
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export const reviewDecisionMeta: Record<ReviewDecision, BadgeMeta> = {
  REJECTED: { label: '已驳回', variant: 'destructive' },
  NEEDS_EVIDENCE: { label: '需补证', variant: 'warning' },
  CONFIRMED: { label: '已确认发现', variant: 'success' },
}

export const pendingReviewMeta: BadgeMeta = { label: '待复核', variant: 'secondary' }

export const conclusionStatusMeta: Record<ExplorationConclusionStatus, BadgeMeta> = {
  VERIFIED: { label: '证据可追溯', variant: 'secondary' },
  UNVERIFIED: { label: '待核实', variant: 'warning' },
  NOT_REACHED: { label: '未达成目标', variant: 'warning' },
  NOT_RECORDED: { label: '无智能体结论', variant: 'secondary' },
}

export const cleanupStatusMeta: Record<ExplorationCleanupStatus, BadgeMeta> = {
  SUCCEEDED: { label: '清理成功', variant: 'success' },
  FAILED: { label: '清理失败', variant: 'destructive' },
  NOT_CONFIGURED: { label: '未配置清理钩子', variant: 'secondary' },
}

export const attachmentStatusLabel: Record<ExplorationAttachmentStatus, string> = {
  AVAILABLE: '附件可用',
  MISSING: '附件缺失',
  EXPIRED: '附件已过期',
  UNAVAILABLE: '附件不可用',
  NONE: '从未提供截图',
}

export function evidenceRefHasResultMaterial(
  ref: Pick<
    components['schemas']['ExplorationEvidenceRef'],
    'attachment_status' | 'read_value' | 'result_material'
  >,
): boolean {
  if (typeof ref.result_material === 'boolean') return ref.result_material
  return ref.attachment_status === 'AVAILABLE' || Boolean(ref.read_value)
}

export function findingIsActionOnly(
  finding: Pick<components['schemas']['ExplorationFinding'], 'evidence' | 'action_only'>,
): boolean {
  if (typeof finding.action_only === 'boolean') return finding.action_only
  return !finding.evidence.some(evidenceRefHasResultMaterial)
}

export const reportReviewStatusMeta: Record<ExplorationReviewStatus, BadgeMeta> = {
  PENDING: pendingReviewMeta,
  REJECTED: reviewDecisionMeta.REJECTED,
  NEEDS_EVIDENCE: reviewDecisionMeta.NEEDS_EVIDENCE,
  CONFIRMED: reviewDecisionMeta.CONFIRMED,
}

export const savedRequestMeta: BadgeMeta = { label: '未开始', variant: 'secondary' }
export const queuedRequestMeta: BadgeMeta = { label: '排队', variant: 'secondary' }
export const runningRequestMeta: BadgeMeta = { label: '探索中', variant: 'default' }
export const waitingLoginRequestMeta: BadgeMeta = { label: '等待登录', variant: 'warning' }
export const waitingInfoRequestMeta: BadgeMeta = { label: '待补充信息', variant: 'warning' }
export const pausingRequestMeta: BadgeMeta = { label: '正在暂停', variant: 'warning' }
export const pausedRequestMeta: BadgeMeta = { label: '已暂停', variant: 'warning' }
export const stoppingRequestMeta: BadgeMeta = { label: '正在停止', variant: 'warning' }
export const finishedRequestMeta: BadgeMeta = { label: '已结束', variant: 'secondary' }
export const unfinishedRequestMeta: BadgeMeta = { label: '未完成', variant: 'warning' }
export const cancelledRequestMeta: BadgeMeta = { label: '已取消', variant: 'outline' }

export const executionStateMeta: Record<ExplorationExecutionState, BadgeMeta> = {
  QUEUED: { label: '排队', variant: 'secondary' },
  RUNNING: { label: '探索中', variant: 'default' },
  PAUSING: { label: '正在暂停', variant: 'warning' },
  CANCELLING: { label: '正在停止', variant: 'warning' },
  FINISHED: { label: '已结束', variant: 'secondary' },
  CANCELLED: { label: '已取消', variant: 'outline' },
}

export function isTerminalRequest(
  request: Pick<ExplorationRequest, 'result' | 'status' | 'execution'>,
): boolean {
  if (request.result) return true
  const state = request.execution?.state
  return state === 'FINISHED' || state === 'CANCELLED'
}

export function requestStatusMeta(
  request: Pick<ExplorationRequest, 'result' | 'status' | 'execution'> & {
    stage?: ExplorationStage | null
    attention?: ExplorationAttention | null
  },
): BadgeMeta {
  const execution = request.execution
  if (request.attention?.kind === 'manual') return pausedRequestMeta
  if (request.attention?.kind === 'question') return waitingInfoRequestMeta
  if (request.attention?.kind === 'login') return waitingLoginRequestMeta
  if (request.stage === 'PAUSING') return pausingRequestMeta
  if (request.stage === 'WAITING_LOGIN') return waitingLoginRequestMeta
  if (request.stage === 'WAITING_INFO') return waitingInfoRequestMeta
  if (!execution) {
    if (request.result) return finishedRequestMeta
    return savedRequestMeta
  }
  switch (execution.state) {
    case 'QUEUED':
      return queuedRequestMeta
    case 'RUNNING':
      return runningRequestMeta
    case 'PAUSING':
      return pausingRequestMeta
    case 'CANCELLING':
      return stoppingRequestMeta
    case 'CANCELLED':
      return cancelledRequestMeta
    case 'FINISHED':
      return request.result ? finishedRequestMeta : unfinishedRequestMeta
  }
  switch (request.status) {
    case 'QUEUED':
      return queuedRequestMeta
    case 'RUNNING':
      return runningRequestMeta
    case 'STOPPED':
      return unfinishedRequestMeta
    case 'RESULT':
      return finishedRequestMeta
    default:
      return savedRequestMeta
  }
}

export function canStartRequest(
  request: Pick<ExplorationRequest, 'status' | 'execution' | 'result'>,
): boolean {
  return request.status === 'SAVED' && request.execution === null && request.result === null
}

export function canPauseRequest(
  request: Pick<ExplorationRequest, 'execution' | 'result' | 'attention'>,
): boolean {
  return (
    request.result === null &&
    request.execution?.state === 'RUNNING' &&
    (request.attention ?? null) === null
  )
}

export function canCancelRequest(
  request: Pick<ExplorationRequest, 'execution' | 'result'>,
): boolean {
  return (
    request.result === null &&
    (request.execution?.state === 'QUEUED' ||
      request.execution?.state === 'RUNNING' ||
      request.execution?.state === 'PAUSING')
  )
}

const STOP_REASON_LABELS: Record<string, BadgeMeta> = {
  GOAL_REACHED: { label: '目标到达', variant: 'success' },
  GOAL_NOT_REACHED: { label: '未到达目标', variant: 'warning' },
  AUTHORIZATION_DENIED: { label: '越权停止', variant: 'destructive' },
  BUDGET_EXHAUSTED: { label: '预算耗尽', variant: 'warning' },
  MODEL_UNAVAILABLE: { label: '模型不可用', variant: 'warning' },
  MODEL_ERROR: { label: '模型错误', variant: 'destructive' },
  EVIDENCE_SOURCE_UNAVAILABLE: { label: '证据来源不可用', variant: 'warning' },
  CANCELLED: { label: '已取消', variant: 'secondary' },
  LOGIN_REQUIRED: { label: '需要登录', variant: 'warning' },
  USER_INPUT_REQUIRED: { label: '需要补充信息', variant: 'warning' },
  NO_PROGRESS: { label: '无进展停止', variant: 'warning' },
  EXECUTION_ERROR: { label: '执行异常', variant: 'destructive' },
}

const STOP_DETAIL_LABELS: Record<string, string> = {
  MODEL_NOT_CONFIGURED: '模型未配置：请在部署侧配置兼容的接口地址、模型名和密钥',
  MODEL_AUTH_FAILED: '模型授权失败：请检查部署侧配置的模型密钥',
  MODEL_UNAVAILABLE: '未找到可用的模型',
  MODEL_INVALID_FORMAT: '模型返回内容或动作格式错误',
  MODEL_TIMEOUT: '模型调用超时',
  MODEL_RESPONSE_TOO_LARGE: '模型响应超过大小上限',
  MODEL_HTTP_ERROR: '模型接口返回错误',
  MODEL_UNREACHABLE: '模型接口不可达',
  EXECUTOR_UNAVAILABLE: '浏览器执行器离线或未就绪',
  EXECUTOR_LOST: '浏览器执行器失联，结果未完全核实',
  EFFECT_UNKNOWN: '执行结果未知，已停止且不会重复派发',
  REPEATED_ACTION: '重复执行相同动作且页面没有变化，已停止以避免重复操作',
  REPEATED_CYCLE: '在相同页面状态之间反复循环，已停止以避免重复操作',
  NO_PROGRESS: '连续多次动作没有带来页面进展，已停止自动探索',
  TARGET_UNREACHABLE: '目标页面不可达',
  TARGET_NOT_CONFIGURED: '未配置访问入口',
  TARGET_URL_INVALID: '探索网址不在访问入口允许范围内',
  TARGET_CHANGED: '登录交还后目标控件已变化，未重新派发未执行的动作',
  OUT_OF_SCOPE_ORIGIN: '页面跳转到未授权来源，已停止且未继续发送页面内容',
  DENIED_PATH: '页面路径不在授权范围，已停止自动探索',
  PAGE_NOT_ALLOWED: '当前页面不在访问入口授权范围内，已停止且未继续发送页面内容',
  USER_DISABLED: '探索账号不存在或已禁用',
  SENSITIVE_PAGE: '遇到登录或敏感页面，已停止自动探索；敏感页面不自动采集',
  LOGIN_REQUIRED: '遇到登录或敏感页面，未完成登录接管或身份核验，已停止',
  LOGIN_TIMEOUT: '登录等待超时，会话与浏览器名额已回收',
  LOGIN_INCOMPLETE: '交还时仍在登录页，未恢复自动化',
  QUESTION_TIMEOUT: '等待补充信息超时，已保留进展',
  MANUAL_TIMEOUT: '人工暂停等待超时，已保留进展',
  USER_ENDED: '用户选择结束补充信息，已保留进展',
  IDENTITY_MISMATCH: '登录账号与访问入口预期身份不符，未恢复自动化',
  WORKSPACE_MISMATCH: '登录项目空间与访问入口预期不符，未恢复自动化',
  IDENTITY_UNVERIFIABLE: '无法核验登录身份，未恢复自动化',
  STEPS_EXCEEDED: '超过动作步数预算',
  MODEL_CALLS_EXCEEDED: '超过模型调用预算',
  DURATION_EXCEEDED: '超过执行时长预算',
  CANCELLED: '已取消，保留部分证据与原因',
  LEASE_EXPIRED: '执行租约已过期',
  START_FAILED: '执行启动失败',
  WORKER_OFFLINE: 'Worker 不在线',
  ENVIRONMENT_PREPARE_FAILED: '环境准备失败：测试数据重置未完成',
}

export function stopDetailText(
  detail: string | null | undefined,
  stopReason?: string | null,
): string {
  if (!detail) return ''
  const key = detail.trim().toUpperCase()
  if (STOP_DETAIL_LABELS[key]) return STOP_DETAIL_LABELS[key]
  if (stopReason && stopReason.trim().toUpperCase() === key) return ''
  return detail
}

export function requestExecutionSummary(request: Pick<ExplorationRequest, 'execution'>): string {
  const execution = request.execution
  if (!execution) return ''
  const parts = [
    `步骤 ${execution.progress.steps}`,
    `模型调用 ${execution.progress.model_calls}`,
  ]
  if (execution.progress.last_action) parts.push(`最近动作 ${execution.progress.last_action}`)
  if (execution.model_version) parts.push(`模型 ${execution.model_version}`)
  if (execution.executor_version) parts.push(`执行器 ${execution.executor_version}`)
  return parts.join(' · ')
}

export function stopReasonMeta(reason: string): BadgeMeta {
  const key = reason.trim().toUpperCase()
  return STOP_REASON_LABELS[key] ?? { label: reason, variant: 'secondary' }
}

export function latestReview(reviews: ExplorationReview[] | undefined): ExplorationReview | null {
  if (!reviews || reviews.length === 0) return null
  return reviews[reviews.length - 1]
}

export function reviewStatusMeta(review: ExplorationReview | null): BadgeMeta {
  return review ? reviewDecisionMeta[review.decision] : pendingReviewMeta
}

export function supplementReasonOf(
  review: Pick<ExplorationReview, 'decision' | 'reason'> | null | undefined,
): string | null {
  if (!review || review.decision !== 'NEEDS_EVIDENCE') return null
  return review.reason
}

export type FactType = 'int' | 'str' | 'bool' | 'number' | 'scalar' | 'json'

export function inferFactType(value: unknown): FactType {
  if (typeof value === 'boolean') return 'bool'
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'number'
  if (typeof value === 'string') return 'str'
  if (value !== null && typeof value === 'object') return 'json'
  return 'scalar'
}

export interface SourceDraft {
  name: string
  fields: Array<{ name: string; type: FactType }>
}

export function inferSources(exploration: Exploration): SourceDraft[] {
  const grouped = new Map<string, Map<string, FactType>>()
  for (const step of exploration.steps) {
    if (step.source === 'agent' || step.source === 'policy') continue
    let fields = grouped.get(step.source)
    if (!fields) {
      fields = new Map<string, FactType>()
      grouped.set(step.source, fields)
    }
    for (const [key, value] of Object.entries(step.facts ?? {})) {
      if (!fields.has(key)) {
        fields.set(key, inferFactType(value))
      }
    }
  }
  if (grouped.size === 0) {
    return [{ name: 'ui', fields: [{ name: 'action', type: 'str' }] }]
  }
  return Array.from(grouped.entries()).map(([name, fields]) => ({
    name,
    fields:
      fields.size === 0
        ? [{ name: 'observed', type: 'bool' }]
        : Array.from(fields.entries()).map(([fieldName, type]) => ({
            name: fieldName,
            type,
          })),
  }))
}

export function evidenceAction(step: Evidence): string {
  const facts = step.facts ?? {}
  if (Array.isArray(facts.actions)) {
    return facts.actions.map((item) => String(item)).join(' → ')
  }
  if (facts.action === 'reset' || facts.action === 'cleanup') {
    const label = facts.action === 'reset' ? '重置测试数据' : '清理测试数据'
    if (facts.ok === true) return `${label}成功`
    if (typeof facts.detail === 'string' && facts.detail) return facts.detail
    return `${label}失败`
  }
  if (typeof facts.action === 'string') return facts.action
  return '—'
}

export function evidenceTarget(step: Evidence): string {
  const facts = step.facts ?? {}
  if (typeof facts.dataset_id === 'string' && facts.dataset_id.length > 0) {
    return `数据集 ${facts.dataset_id}`
  }
  if (typeof facts.target === 'string' && facts.target.length > 0) return facts.target
  if (typeof facts.path === 'string' && facts.path.length > 0) return facts.path
  return '—'
}

export function evidenceNote(step: Evidence): string {
  const facts = step.facts ?? {}
  if (facts.action === 'finding' && typeof facts.text === 'string' && facts.text.length > 0) {
    return `发现：${facts.text}`
  }
  if (typeof facts.goal_basis === 'string' && facts.goal_basis.length > 0) return facts.goal_basis
  if (typeof facts.stop_reason === 'string') {
    const code = typeof facts.code === 'string' ? `（${facts.code}）` : ''
    return `${facts.stop_reason}${code}`
  }
  return ''
}

export function requestStopDetail(request: Pick<ExplorationRequest, 'execution' | 'result'>): string {
  const detail = request.execution?.stop_detail
  if (!detail) return ''
  return (
    stopDetailText(detail, request.execution?.stop_reason ?? request.result?.stop_reason) || detail
  )
}
