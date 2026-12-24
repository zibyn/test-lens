import type { components } from '@/api/schema'

export type Run = components['schemas']['Run']
export type RunState = components['schemas']['RunState']
export type RunSelection = Run['selection']
export type RunSource = Run['source']
export type Verdict = components['schemas']['Verdict']
export type Decision = components['schemas']['GateConclusion']
export type Stability = components['schemas']['Stability']
export type Trial = components['schemas']['Trial']
export type TrialState = components['schemas']['TrialState']
export type AttemptState = components['schemas']['AttemptState']
export type CheckStatus = components['schemas']['CheckResult']['status']

export type BadgeVariant =
  | 'default'
  | 'secondary'
  | 'destructive'
  | 'outline'
  | 'success'
  | 'warning'

export interface BadgeMeta {
  label: string
  variant: BadgeVariant
}

export const runStateMeta: Record<RunState, BadgeMeta> = {
  QUEUED: { label: '排队中', variant: 'secondary' },
  RUNNING: { label: '运行中', variant: 'default' },
  CANCELLING: { label: '取消中', variant: 'warning' },
  FINISHED: { label: '已结束', variant: 'secondary' },
  CANCELLED: { label: '已取消', variant: 'outline' },
}

export const verdictMeta: Record<Verdict, BadgeMeta> = {
  PASS: { label: '通过', variant: 'success' },
  FAIL: { label: '失败', variant: 'destructive' },
  UNKNOWN: { label: '无法判定', variant: 'warning' },
}

export const decisionMeta: Record<Decision, BadgeMeta> = {
  BLOCKED: { label: '关键项阻断', variant: 'destructive' },
  INCOMPLETE: { label: '依据不完整', variant: 'warning' },
  REGRESSION: { label: '出现退化', variant: 'destructive' },
  FAILED: { label: '未通过', variant: 'destructive' },
  CLEAR: { label: '当前范围通过', variant: 'success' },
}

export const trialStateMeta: Record<TrialState, BadgeMeta> = {
  READY: { label: '待执行', variant: 'secondary' },
  RUNNING: { label: '执行中', variant: 'default' },
  DONE: { label: '已完成', variant: 'secondary' },
  CANCELLED: { label: '已取消', variant: 'secondary' },
}

export const attemptStateMeta: Record<AttemptState, BadgeMeta> = {
  ACTIVE: { label: '进行中', variant: 'default' },
  COMPLETED: { label: '已完成', variant: 'secondary' },
  EXPIRED: { label: '已过期', variant: 'warning' },
  CANCELLED: { label: '已取消', variant: 'secondary' },
}

export const checkStatusMeta: Record<CheckStatus, BadgeMeta> = {
  PASS: { label: '通过', variant: 'success' },
  FAIL: { label: '失败', variant: 'destructive' },
  UNKNOWN: { label: '无法判定', variant: 'warning' },
  SCORED: { label: '已评分', variant: 'secondary' },
  UNSCORED: { label: '未评分', variant: 'secondary' },
}

export const rowStateMeta: Record<Stability, BadgeMeta> = {
  STABLE: { label: '全部通过', variant: 'success' },
  UNSTABLE: { label: '有失败', variant: 'destructive' },
  INCOMPLETE: { label: '有未知结果', variant: 'warning' },
}

export const selectionKindLabels: Record<RunSelection['kind'], string> = {
  all: '全量测试',
  selected: '指定样例',
  failed: '复测失败样例',
}

export const sourceKindLabels: Record<RunSource['kind'], string> = {
  live: '平台执行',
  imported: '导入评测',
}

export function selectionLabel(selection: RunSelection): string {
  if (selection.kind === 'selected') {
    return `${selectionKindLabels.selected}（${selection.pairs.length} 个样例）`
  }
  if (selection.kind === 'failed') {
    return selectionKindLabels.failed
  }
  return selectionKindLabels.all
}

export function sourceLabel(source: RunSource): string {
  if (source.kind === 'imported') {
    return `导入评测（${source.source_label}）`
  }
  return sourceKindLabels.live
}

export const reasonLabels: Record<string, string> = {
  ASSERTION_FAILED: '检查未通过',
  MISSING_FACT: '缺少事实',
  TARGET_NOT_FOUND: '未找到目标',
  TARGET_AMBIGUOUS: '目标不唯一',
  WAIT_TIMEOUT: '等待超时',
  ACTION_FAILED: '动作失败',
  TARGET_UNREACHABLE: '目标不可达',
  INVALID_TYPE: '类型不符',
  MISSING_RECORD: '缺少记录',
  NO_SCORE: '无评分',
  UNKNOWN: '未知原因',
  AUTHORIZATION_DENIED: '越权被拒',
  CANCELLED: '已取消',
  EFFECT_UNKNOWN: '效果未知',
  ENVIRONMENT_PREPARE_FAILED: '环境准备失败',
  EXECUTOR_LOST: '执行器失联',
  LEASE_LOST: '租约丢失',
  LOGIN_REQUIRED: '需要登录',
  START_FAILED: '启动失败',
  DURATION_EXCEEDED: '超过时长限制',
  SENSITIVE_PAGE: '敏感页面',
}

export function reasonLabel(code: string): string {
  const label = Object.hasOwn(reasonLabels, code) ? reasonLabels[code] : undefined
  return label ? `${label}（${code}）` : code
}

export const countHelp = {
  planned: '本次运行的计划样例测试次数，等于入选样例数乘以重复次数',
  passed: '判定为通过的样例测试次数',
  failed: '判定为失败的样例测试次数',
  unknown: '判定为无法判定的样例测试次数',
  blocked: '包含关键检查项失败的样例测试次数',
  stable: '所有重复结果均为通过的样例数',
  rows: '本次运行涉及的样例数',
} as const

export function isActive(state: RunState): boolean {
  return state === 'QUEUED' || state === 'RUNNING' || state === 'CANCELLING'
}

/** 前台每 2 秒轮询，页面进入后台后降到 10 秒。 */
export function activePollInterval(): number {
  return typeof document !== 'undefined' && document.hidden ? 10_000 : 2_000
}
