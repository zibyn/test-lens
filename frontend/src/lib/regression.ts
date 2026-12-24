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

function newSubmissionKey() {
  const bytes = new Uint8Array(16)
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256)
    }
  }
  return `regression-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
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
  const grants = field('grants').split(/[,\s，]+/).filter(Boolean)
  const resetPath = field('reset')
  const cleanupPath = field('cleanup')
  let hooks: { reset_url: string; cleanup_url: string } | undefined
  if (resetPath || cleanupPath || grants.length) {
    const reset = resetPath && URL.parse(resetPath, origin)
    const cleanup = cleanupPath && URL.parse(cleanupPath, origin)
    if (!reset || !cleanup || reset.origin !== origin || cleanup.origin !== origin) {
      return { error: '请同时填写与目标网址同源的重置和清理路径' }
    }
    hooks = { reset_url: reset.href, cleanup_url: cleanup.href }
  }
  return {
    request: {
      version: 1,
      kind: 'regression',
      idempotency_key: newSubmissionKey(),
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
        ...hooks,
      },
      policy: {
        budget: { max_steps: 30, max_duration_ms: 120_000 },
        authorized_grants: grants,
      },
      script,
    },
  }
}
