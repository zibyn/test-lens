import type { components } from '@/api/schema'

export function isExternal(testCase: components['schemas']['Case']) {
  return Object.keys(testCase.sources ?? {}).length > 0
}
