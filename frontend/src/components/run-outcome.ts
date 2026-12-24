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
  const gap =
    outcome.unknown > 0 || (outcome.unknown_checks ?? 0) > 0 || outcome.decision === 'INCOMPLETE'
  if (violation && gap) {
    return partial ? '修复失败项、补充缺证，并运行全量测试' : '修复失败项并补充缺证'
  }
  if (violation) {
    return partial ? '修复失败项，并运行全量测试' : '修复失败项后重新运行'
  }
  if (gap) {
    return partial ? '补充证据，并运行全量测试' : '补充证据后重新运行'
  }
  if (partial) {
    return run.selection.kind === 'failed' ? '复测失败样例仍需全量测试' : '指定样例仍需全量测试'
  }
  if (outcome.decision === 'CLEAR') return '单次通过；选择对照运行确认版本变化'
  return '选择对照运行进行版本对比'
}
