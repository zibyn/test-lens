import { Link } from '@tanstack/react-router'
import { shortId } from '@/lib/format'
import { cn } from '@/lib/utils'

export function RunLink({
  runId,
  short = false,
  className,
}: {
  runId: string
  short?: boolean
  className?: string
}) {
  return (
    <Link
      to="/runs/$runId"
      params={{ runId }}
      title={runId}
      className={cn(
        'rounded-sm font-mono text-xs underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
        className,
      )}
    >
      {short ? shortId(runId) : runId}
    </Link>
  )
}
