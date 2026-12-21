import type { components } from '@/api/schema'
import type { RunSelection } from '@/lib/run-status'

export type RegressionTask = Pick<
  components['schemas']['LiveRunRequest'],
  'system_id' | 'build_id' | 'suite' | 'repeats'
> & {
  selection: Exclude<RunSelection, { kind: 'failed' }>
}

export function isExternal(testCase: components['schemas']['Case']) {
  return Object.keys(testCase.sources ?? {}).length > 0
}

export function regressionRequest(form: FormData, task: RegressionTask) {
  const field = (name: string) => String(form.get(name) ?? '').trim()
  const target = URL.parse(field('target'))
  if (!target || !['https:', 'http:'].includes(target.protocol)) {
    return { error: '请填写有效的 http 或 https 目标网址' }
  }
  const script = field('script')
  if (!/\.m?js$/.test(script) || script.startsWith('/') || script.split('/').includes('..')) {
    return { error: '请填写项目目录内的 .js 或 .mjs 脚本相对路径' }
  }
  const { origin } = target
  const reset = URL.parse(field('reset'), origin)
  const cleanup = URL.parse(field('cleanup'), origin)
  if (!field('reset') || !field('cleanup') || reset?.origin !== origin || cleanup?.origin !== origin) {
    return { error: '请填写与目标网址同源的重置与清理接口路径' }
  }
  return {
    request: {
      version: 1,
      kind: 'regression',
      approved_task: {
        system_id: task.system_id,
        build_id: task.build_id,
        suite_id: task.suite.id,
        suite_version: task.suite.version,
        repeats: task.repeats,
      },
      selection: task.selection,
      target: {
        url: target.href,
        authorized_origins: [origin],
        audit_origin: origin,
        reset_url: reset.href,
        cleanup_url: cleanup.href,
      },
      policy: {
        budget: { max_steps: 30, max_duration_ms: 120_000 },
        authorized_grants: field('grants').split(/[,\s，]+/).filter(Boolean),
      },
      script,
    },
  }
}
