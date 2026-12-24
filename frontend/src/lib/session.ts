import { queryOptions, useQuery } from '@tanstack/react-query'
import { api, setCsrfToken, unwrap } from '@/api/client'
import type { components } from '@/api/schema'

export type Session = components['schemas']['Session']

export const sessionQueryKey = ['session'] as const

export const sessionQueryOptions = queryOptions({
  queryKey: sessionQueryKey,
  queryFn: async (): Promise<Session | null> => {
    const result = await api.GET('/api/v1/session')
    if (result.response.status === 401) {
      setCsrfToken(null)
      return null
    }
    const session = await unwrap(result)
    setCsrfToken(session.csrf_token ?? null)
    return session
  },
  retry: false,
  staleTime: 30_000,
})

export function useSession() {
  return useQuery(sessionQueryOptions)
}
