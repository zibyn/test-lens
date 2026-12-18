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

export type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline'

export interface BadgeMeta {
  label: string
  variant: BadgeVariant
  className?: string
}

const successClass = 'border-emerald-500/40 text-emerald-700 dark:text-emerald-400'
const warningClass = 'border-amber-500/40 text-amber-700 dark:text-amber-400'

export const runStateMeta: Record<RunState, BadgeMeta> = {
  QUEUED: { label: '排队中', variant: 'secondary' },
  RUNNING: { label: '运行中', variant: 'default' },
  CANCELLING: { label: '取消中', variant: 'outline', className: warningClass },
  FINISHED: { label: '已结束', variant: 'outline', className: successClass },
  CANCELLED: { label: '已取消', variant: 'outline' },
}

export const verdictMeta: Record<Verdict, BadgeMeta> = {
  PASS: { label: '通过', variant: 'outline', className: successClass },
  FAIL: { label: '失败', variant: 'destructive' },
  UNKNOWN: { label: '未知', variant: 'outline', className: warningClass },
}

export const decisionMeta: Record<Decision, BadgeMeta> = {
  BLOCKED: { label: '阻断', variant: 'destructive' },
  INCOMPLETE: { label: '不完整', variant: 'outline', className: warningClass },
  REGRESSION: { label: '回归', variant: 'destructive' },
  FAILED: { label: '失败', variant: 'destructive' },
  CLEAR: { label: '通过', variant: 'outline', className: successClass },
}

export const trialStateMeta: Record<TrialState, BadgeMeta> = {
  READY: { label: '待执行', variant: 'secondary' },
  RUNNING: { label: '执行中', variant: 'default' },
  DONE: { label: '已完成', variant: 'outline', className: successClass },
  CANCELLED: { label: '已取消', variant: 'secondary' },
}

export const attemptStateMeta: Record<AttemptState, BadgeMeta> = {
  ACTIVE: { label: '进行中', variant: 'default' },
  COMPLETED: { label: '已完成', variant: 'outline', className: successClass },
  EXPIRED: { label: '已过期', variant: 'outline', className: warningClass },
  CANCELLED: { label: '已取消', variant: 'secondary' },
}

export const checkStatusMeta: Record<CheckStatus, BadgeMeta> = {
  PASS: { label: '通过', variant: 'outline', className: successClass },
  FAIL: { label: '失败', variant: 'destructive' },
  UNKNOWN: { label: '未知', variant: 'outline', className: warningClass },
  SCORED: { label: '已评分', variant: 'secondary' },
  UNSCORED: { label: '未评分', variant: 'secondary' },
}

export const rowStateMeta: Record<RowState, BadgeMeta> = {
  STABLE: { label: '稳定', variant: 'outline', className: successClass },
  UNSTABLE: { label: '不稳定', variant: 'destructive' },
  INCOMPLETE: { label: '不完整', variant: 'outline', className: warningClass },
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

export function isActive(state: RunState): boolean {
  return state === 'QUEUED' || state === 'RUNNING' || state === 'CANCELLING'
}

/** 前台每 2 秒轮询，页面进入后台后降到 10 秒。 */
export function activePollInterval(): number {
  return typeof document !== 'undefined' && document.hidden ? 10_000 : 2_000
}
