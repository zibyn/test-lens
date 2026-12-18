import { CircleAlertIcon, InboxIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'

export function LoadingState({ label = '加载中…' }: { label?: string }) {
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <Spinner />
      <span>{label}</span>
    </div>
  )
}

export function ErrorAlert({
  children,
  className,
  action,
}: {
  children: ReactNode
  className?: string
  action?: ReactNode
}) {
  return (
    <Alert variant="destructive" className={cn('border-destructive/30', className)}>
      <CircleAlertIcon />
      <AlertDescription>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>{children}</span>
          {action}
        </div>
      </AlertDescription>
    </Alert>
  )
}

export function EmptyState({
  title,
  description,
  compact = false,
  icon,
}: {
  title: string
  description?: string
  compact?: boolean
  icon?: ReactNode
}) {
  return (
    <Empty className={compact ? 'p-4' : undefined}>
      <EmptyHeader>
        <EmptyMedia variant="icon">{icon ?? <InboxIcon />}</EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        {description && <EmptyDescription>{description}</EmptyDescription>}
      </EmptyHeader>
    </Empty>
  )
}
