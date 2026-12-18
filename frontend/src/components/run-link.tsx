import { Link } from '@tanstack/react-router'
import { cn } from '@/lib/utils'

export function RunLink({ runId, className }: { runId: string; className?: string }) {
  return (
    <Link
      to="/runs/$runId"
      params={{ runId }}
      className={cn('font-mono text-xs underline-offset-4 hover:underline', className)}
    >
      {runId}
    </Link>
  )
}
