import type { components } from '@/api/schema'

type RunListItem = components['schemas']['RunListItem']
type RunOutcome = components['schemas']['RunOutcome']

export function runOutcomeNextStep(
  run: Pick<RunListItem, 'selection' | 'state'>,
  outcome: RunOutcome,
): string {
  const partial = run.selection.kind !== 'all'
  const violation =
    outcome.failed > 0 ||
    outcome.decision === 'BLOCKED' ||
    outcome.decision === 'FAILED' ||
    outcome.decision === 'REGRESSION'
  const gap = outcome.unknown > 0 || outcome.decision === 'INCOMPLETE'
  if (violation && gap) {
    return partial ? '修复违规项、补充缺证并完成全量回归' : '修复违规项并补充缺证'
  }
  if (violation) {
    return partial ? '修复违规项并完成全量回归' : '修复违规项后重新运行'
  }
  if (gap) {
    return partial ? '补充证据并完成全量回归' : '补充证据后重新运行'
  }
  if (partial) return '仍需全量回归'
  if (outcome.decision === 'CLEAR') return '单次通过；选择基线确认版本变化'
  return '选择基线进行版本对比'
}
