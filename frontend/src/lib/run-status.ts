import type { components } from '@/api/schema'

export type Run = components['schemas']['RunRead']
export type RunStatus = components['schemas']['RunStatus']

type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline'

export const runStatusMeta: Record<
  RunStatus,
  { label: string; variant: BadgeVariant; className?: string }
> = {
  pending: { label: '排队中', variant: 'secondary' },
  running: { label: '运行中', variant: 'default' },
  succeeded: {
    label: '成功',
    variant: 'outline',
    className: 'border-emerald-500/40 text-emerald-700 dark:text-emerald-400',
  },
  failed: { label: '失败', variant: 'destructive' },
}

export function isActive(status: RunStatus): boolean {
  return status === 'pending' || status === 'running'
}
