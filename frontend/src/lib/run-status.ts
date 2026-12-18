import type { components } from '@/api/schema'

export type Run = components['schemas']['Run']
export type RunState = components['schemas']['RunState']
export type RunMode = Run['mode']
export type RunScope = Run['scope']
export type Verdict = components['schemas']['Verdict']
export type Decision = components['schemas']['Summary']['decision']
export type Trial = components['schemas']['Trial']
export type TrialState = components['schemas']['TrialState']
export type AttemptState = components['schemas']['AttemptState']
export type CheckStatus = components['schemas']['CheckResult']['status']
export type RowState = components['schemas']['Delta']['before']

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
  FINISHED: { label: '已结束', variant: 'success' },
  CANCELLED: { label: '已取消', variant: 'outline' },
}

export const verdictMeta: Record<Verdict, BadgeMeta> = {
  PASS: { label: '通过', variant: 'success' },
  FAIL: { label: '失败', variant: 'destructive' },
  UNKNOWN: { label: '未知', variant: 'warning' },
}

export const decisionMeta: Record<Decision, BadgeMeta> = {
  BLOCKED: { label: '阻断', variant: 'destructive' },
  INCOMPLETE: { label: '不完整', variant: 'warning' },
  REGRESSION: { label: '回归', variant: 'destructive' },
  FAILED: { label: '失败', variant: 'destructive' },
  CLEAR: { label: '通过', variant: 'success' },
}

export const trialStateMeta: Record<TrialState, BadgeMeta> = {
  READY: { label: '待执行', variant: 'secondary' },
  RUNNING: { label: '执行中', variant: 'default' },
  DONE: { label: '已完成', variant: 'success' },
  CANCELLED: { label: '已取消', variant: 'secondary' },
}

export const attemptStateMeta: Record<AttemptState, BadgeMeta> = {
  ACTIVE: { label: '进行中', variant: 'default' },
  COMPLETED: { label: '已完成', variant: 'success' },
  EXPIRED: { label: '已过期', variant: 'warning' },
  CANCELLED: { label: '已取消', variant: 'secondary' },
}

export const checkStatusMeta: Record<CheckStatus, BadgeMeta> = {
  PASS: { label: '通过', variant: 'success' },
  FAIL: { label: '失败', variant: 'destructive' },
  UNKNOWN: { label: '未知', variant: 'warning' },
  SCORED: { label: '已评分', variant: 'secondary' },
  UNSCORED: { label: '未评分', variant: 'secondary' },
}

export const rowStateMeta: Record<RowState, BadgeMeta> = {
  STABLE: { label: '稳定', variant: 'success' },
  UNSTABLE: { label: '不稳定', variant: 'destructive' },
  INCOMPLETE: { label: '不完整', variant: 'warning' },
}

export const modeLabels: Record<RunMode, string> = {
  live: '实时',
  import: '导入',
}

export const scopeLabels: Record<RunScope, string> = {
  all: '全部',
  selected: '选定行',
  failed: '失败复跑',
}

export const countHelp = {
  planned: '本次运行的试验总数，等于参与行数乘以重复次数',
  passed: '判定为通过的试验数',
  failed: '判定为失败的试验数',
  unknown: '判定为未知的试验数',
  blocked: '包含阻断性检查失败的试验数',
  stable: '多次重复结果稳定一致的用例行数',
  rows: '本次运行涉及的用例行数',
} as const

export function isActive(state: RunState): boolean {
  return state === 'QUEUED' || state === 'RUNNING' || state === 'CANCELLING'
}

/** 前台每 2 秒轮询，页面进入后台后降到 10 秒。 */
export function activePollInterval(): number {
  return typeof document !== 'undefined' && document.hidden ? 10_000 : 2_000
}
