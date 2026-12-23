import { Badge } from '@/components/ui/badge'
import {
  requestStatusMeta,
  reviewStatusMeta,
  stopReasonMeta,
  type ExplorationRequest,
} from '@/lib/exploration'

export function ExplorationTaskStatus({ request }: { request: ExplorationRequest }) {
  const status = requestStatusMeta(request)
  const stopReason = request.result?.stop_reason ?? request.execution?.stop_reason ?? null
  const review = request.result?.latest_review ?? null
  return (
    <div className="flex flex-wrap items-center gap-1">
      <Badge variant={status.variant}>{status.label}</Badge>
      {stopReason && (
        <Badge variant={stopReasonMeta(stopReason).variant} title={stopReason}>
          {stopReasonMeta(stopReason).label}
        </Badge>
      )}
      {request.result && (
        <Badge variant={reviewStatusMeta(review).variant}>{reviewStatusMeta(review).label}</Badge>
      )}
    </div>
  )
}
