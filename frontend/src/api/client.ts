import createClient from 'openapi-fetch'
import type { paths } from './schema'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
let csrfToken: string | null = null

export function setCsrfToken(token: string | null): void {
  csrfToken = token
}

/** 清理当前浏览器会话的缓存、待提交内容并通知长连接关闭。 */
export function clearClientSession(): void {
  csrfToken = null
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.clear()
  } catch {
    // Storage may be unavailable in restricted browser modes.
  }
  try {
    window.localStorage.clear()
  } catch {
    // Storage may be unavailable in restricted browser modes.
  }
  window.dispatchEvent(new Event('test-lens:session-ended'))
}

export const api = createClient<paths>({ baseUrl: '/' })

api.use({
  onRequest({ request }) {
    if (csrfToken && !SAFE_METHODS.has(request.method.toUpperCase())) {
      request.headers.set('X-CSRF-Token', csrfToken)
    }
    return request
  },
  onResponse({ response }) {
    if (response.status === 401) {
      let path = ''
      try {
        path = new URL(response.url).pathname
      } catch {
        path = ''
      }
      if (!path.endsWith('/api/v1/session')) {
        clearClientSession()
      }
    }
    return response
  },
})

export interface ErrorEnvelope {
  code: string
  message: string
  field: string | null
  retryable: boolean
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly field: string | null
  readonly retryable: boolean

  constructor(status: number, body: ErrorEnvelope) {
    super(body.message)
    this.name = 'ApiError'
    this.status = status
    this.code = body.code
    this.field = body.field
    this.retryable = body.retryable
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function legacyDetailMessage(error: unknown): string | null {
  const record = asRecord(error)
  const detail = record?.detail
  if (typeof detail === 'string') {
    return detail
  }
  if (Array.isArray(detail)) {
    const messages = detail
      .map((item) => asRecord(item)?.msg)
      .filter((msg): msg is string => typeof msg === 'string' && msg.length > 0)
    if (messages.length > 0) {
      return messages.join('；')
    }
  }
  if (typeof error === 'string' && error.length > 0) {
    return error
  }
  return null
}

function parseError(error: unknown, status: number): ErrorEnvelope {
  const record = asRecord(error)
  if (record && typeof record.code === 'string' && typeof record.message === 'string') {
    return {
      code: record.code,
      message: record.message,
      field: typeof record.field === 'string' ? record.field : null,
      retryable: typeof record.retryable === 'boolean' ? record.retryable : false,
    }
  }
  const detailMessage = legacyDetailMessage(error)
  if (detailMessage) {
    return { code: 'HTTP_ERROR', message: detailMessage, field: null, retryable: false }
  }
  return {
    code: status >= 500 ? 'INTERNAL_ERROR' : 'HTTP_ERROR',
    message: `请求失败 (${status})`,
    field: null,
    retryable: status >= 500,
  }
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
  throw new ApiError(result.response.status, parseError(result.error, result.response.status))
}

export function formatApiError(error: unknown): string {
  if (error instanceof ApiError) {
    return error.field ? `${error.message}（字段：${error.field}）` : error.message
  }
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}
