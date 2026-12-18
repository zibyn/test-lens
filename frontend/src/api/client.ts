import createClient from 'openapi-fetch'
import type { paths } from './schema'

export const api = createClient<paths>({ baseUrl: '/' })

type ErrorDetail = string | Array<{ msg?: string }> | undefined

function errorMessage(error: unknown, status: number): string {
  const detail = (error as { detail?: ErrorDetail } | undefined)?.detail
  if (typeof detail === 'string') {
    return detail
  }
  const messages = Array.isArray(detail)
    ? detail.map((item) => item.msg).filter((msg): msg is string => Boolean(msg))
    : []
  return messages.length > 0 ? messages.join('；') : `请求失败 (${status})`
}

/** 把 openapi-fetch 的返回解包成数据；非 2xx 时抛出后端返回的错误信息。 */
export async function unwrap<T>(result: {
  data?: T
  error?: unknown
  response: Response
}): Promise<T> {
  if (result.response.ok && result.data !== undefined) {
    return result.data
  }
  throw new Error(errorMessage(result.error, result.response.status))
}
