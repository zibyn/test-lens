import { Link } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import {
  requestStatusMeta,
  reviewStatusMeta,
  stopReasonMeta,
  type ExplorationAttention,
  type ExplorationRequest,
} from '@/lib/exploration'

export function AttentionCountdown({ attention }: { attention: ExplorationAttention }) {
  const [baseline, setBaseline] = useState(() => ({
    remaining: attention.remaining_ms,
    at: Date.now(),
  }))
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setBaseline({ remaining: attention.remaining_ms, at: Date.now() })
    setNow(Date.now())
  }, [attention.expires_ms, attention.remaining_ms])
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const remaining = Math.max(0, baseline.remaining - (now - baseline.at))
  if (remaining <= 0) return <span className="tabular-nums">等待已超时</span>
  return <span className="tabular-nums">等待剩余 {Math.ceil(remaining / 1000)} 秒</span>
}

export function ExplorationTaskStatus({ request }: { request: ExplorationRequest }) {
  const status = requestStatusMeta(request)
  const stopReason = request.result?.stop_reason ?? request.execution?.stop_reason ?? null
  const review = request.result?.latest_review ?? null
  const attention = request.attention ?? null
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-1">
        <Badge variant={status.variant}>{status.label}</Badge>
        {stopReason && (
          <Badge variant={stopReasonMeta(stopReason).variant} title={stopReason}>
            {stopReasonMeta(stopReason).label}
          </Badge>
        )}
        {request.result && (
          <Badge
            variant={reviewStatusMeta(review).variant}
            data-review-status={review?.decision ?? 'PENDING'}
          >
            {reviewStatusMeta(review).label}
          </Badge>
        )}
      </div>
      {attention && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <AttentionCountdown attention={attention} />
          <Link
            to="/explorations/tasks/$requestId"
            params={{ requestId: request.id }}
            className="font-medium text-warning underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            {attention.kind === 'question'
              ? '补充信息'
              : attention.kind === 'manual'
                ? '继续或接管'
                : attention.action === 'reconnect_login'
                  ? '重连登录'
                  : '接管登录'}
          </Link>
        </div>
      )}
    </div>
  )
}
