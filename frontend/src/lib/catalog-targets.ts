import type { components } from '@/api/schema'
import { ID_PATTERN, parseHttpUrl } from '@/lib/exploration'

export type CatalogTarget = components['schemas']['CatalogTarget']
export type CatalogTargetCreate = components['schemas']['CatalogTargetCreate']

export interface CatalogTargetFormState {
  build_id: string
  base_url: string
  systems: string[]
}

export interface CatalogTargetIssue {
  field: string
  message: string
}

export function emptyCatalogTargetFormState(): CatalogTargetFormState {
  return { build_id: '', base_url: '', systems: [] }
}

export function catalogTargetFormStateFromTarget(
  target: CatalogTarget,
): CatalogTargetFormState {
  return {
    build_id: target.build_id,
    base_url: target.base_url,
    systems: [...target.systems],
  }
}

export function validateCatalogTargetForm(
  state: CatalogTargetFormState,
): CatalogTargetIssue[] {
  const issues: CatalogTargetIssue[] = []

  const buildId = state.build_id.trim()
  if (!buildId) {
    issues.push({ field: 'build_id', message: '请填写构建 ID' })
  } else if (!ID_PATTERN.test(buildId)) {
    issues.push({
      field: 'build_id',
      message: '构建 ID 需以字母开头，仅包含字母、数字、下划线或短横线',
    })
  }

  const baseUrl = state.base_url.trim()
  if (!baseUrl) {
    issues.push({ field: 'base_url', message: '请填写服务根地址' })
  } else {
    const parsed = parseHttpUrl(baseUrl)
    if (
      !parsed ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      issues.push({
        field: 'base_url',
        message: '服务根地址必须是仅包含协议与主机的 http 或 https 地址',
      })
    }
  }

  const systems = state.systems
    .map((value, index) => ({ value: value.trim(), index }))
    .filter((item) => item.value.length > 0)
  if (systems.length === 0) {
    issues.push({ field: 'systems', message: '请至少填写一个允许系统' })
  }
  for (const item of systems) {
    if (!ID_PATTERN.test(item.value)) {
      issues.push({
        field: `systems.${item.index}`,
        message: `允许系统第 ${item.index + 1} 项需以字母开头，仅包含字母、数字、下划线或短横线`,
      })
    }
  }

  return issues
}

export function toCatalogTargetPayload(
  state: CatalogTargetFormState,
): CatalogTargetCreate {
  const systems: string[] = []
  for (const raw of state.systems) {
    const value = raw.trim()
    if (value && !systems.includes(value)) systems.push(value)
  }
  return {
    build_id: state.build_id.trim(),
    base_url: state.base_url.trim(),
    systems,
  }
}
