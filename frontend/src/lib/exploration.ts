import type { components } from '@/api/schema'
import type { BadgeMeta } from '@/lib/run-status'

export type Exploration = components['schemas']['Exploration']
export type ExplorationListItem = components['schemas']['ExplorationListItem']
export type ExplorationRequest = components['schemas']['ExplorationRequest']
export type ExplorationRequestResult = components['schemas']['ExplorationRequestResult']
export type ExplorationReview = components['schemas']['ExplorationReview']
export type ReviewDecision = components['schemas']['ReviewDecision']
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
  CONFIRMED: { label: '已确认', variant: 'success' },
}

export const pendingReviewMeta: BadgeMeta = { label: '待复核', variant: 'secondary' }

export const savedRequestMeta: BadgeMeta = { label: '已保存，未开始', variant: 'secondary' }
export const receivedRequestMeta: BadgeMeta = { label: '已收到结果', variant: 'success' }

export function requestStatusMeta(request: Pick<ExplorationRequest, 'result'>): BadgeMeta {
  return request.result ? receivedRequestMeta : savedRequestMeta
}

export function explorationRequestFile(request: Pick<ExplorationRequest, 'id'>): string {
  return `explore-${request.id}.json`
}

export function explorationRequestDownload(request: ExplorationRequest) {
  return {
    kind: 'exploration' as const,
    exploration_request_id: request.id,
    url: request.url,
    goal: request.goal,
    authorized_origins: request.authorized_origins,
    budget: request.budget,
  }
}

const STOP_REASON_LABELS: Record<string, BadgeMeta> = {
  GOAL_REACHED: { label: '目标到达', variant: 'success' },
  GOAL_NOT_REACHED: { label: '未到达目标', variant: 'warning' },
  AUTHORIZATION_DENIED: { label: '越权停止', variant: 'destructive' },
  BUDGET_EXHAUSTED: { label: '预算耗尽', variant: 'warning' },
  MODEL_UNAVAILABLE: { label: '模型不可用', variant: 'warning' },
  MODEL_ERROR: { label: '模型错误', variant: 'destructive' },
  EVIDENCE_SOURCE_UNAVAILABLE: { label: '证据来源不可用', variant: 'warning' },
  CANCELLED: { label: '已中止', variant: 'secondary' },
  EXECUTION_ERROR: { label: '执行异常', variant: 'destructive' },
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
  if (typeof facts.action === 'string') return facts.action
  return '—'
}

export function evidenceTarget(step: Evidence): string {
  const facts = step.facts ?? {}
  if (typeof facts.target === 'string' && facts.target.length > 0) return facts.target
  if (typeof facts.path === 'string' && facts.path.length > 0) return facts.path
  return '—'
}

export function evidenceNote(step: Evidence): string {
  const facts = step.facts ?? {}
  if (typeof facts.goal_basis === 'string' && facts.goal_basis.length > 0) return facts.goal_basis
  if (typeof facts.stop_reason === 'string') {
    const code = typeof facts.code === 'string' ? `（${facts.code}）` : ''
    return `${facts.stop_reason}${code}`
  }
  return ''
}
