import { useCallback, useRef } from 'react'
import { newIdempotencyKey } from '@/lib/exploration'

export interface PendingPublish {
  fingerprint: string
  key: string
}

export interface DraftPublishSubmission extends PendingPublish {
  draftId: string
  expectedRevision: number
  expectedVersion: number
}

/**
 * Reuses the idempotency key for an unchanged publish payload so a retry after
 * a lost response replays the original write instead of creating a new one.
 */
export function usePendingPublish<T extends PendingPublish>() {
  const pendingRef = useRef<T | null>(null)

  const resolve = useCallback((fingerprint: string, create: (key: string) => T): T => {
    const pending = pendingRef.current
    if (pending !== null && pending.fingerprint === fingerprint) {
      return pending
    }
    const next = create(newIdempotencyKey())
    pendingRef.current = next
    return next
  }, [])

  const clear = useCallback(() => {
    pendingRef.current = null
  }, [])

  return { resolve, clear }
}
