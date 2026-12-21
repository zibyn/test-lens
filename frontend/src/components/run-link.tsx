import { Link, useLocation, useRouter } from '@tanstack/react-router'
import { Button } from '@/components/ui/button'
import { shortId } from '@/lib/format'
import { cn } from '@/lib/utils'

declare module '@tanstack/react-router' {
  interface HistoryState {
    fromRunList?: boolean
  }
}

export function ReturnToRuns() {
  const router = useRouter()
  const fromRunList = useLocation({ select: (location) => location.state.fromRunList })
  return (
    <Button variant="outline" asChild>
      <Link
        to="/runs"
        search={{ view: 'history' }}
        onClick={(event) => {
          if (fromRunList && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
            event.preventDefault()
            router.history.back()
          }
        }}
      >
        返回列表
      </Link>
    </Button>
  )
}

export function RunLink({
  runId,
  short = false,
  className,
}: {
  runId: string
  short?: boolean
  className?: string
}) {
  const fromRunList = useLocation({ select: (location) => location.pathname === '/runs' })
  return (
    <Link
      to="/runs/$runId"
      params={{ runId }}
      state={{ fromRunList }}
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
