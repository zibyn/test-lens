import { Badge } from '@/components/ui/badge'
import type { BadgeMeta } from '@/lib/run-status'

interface StatusBadgeProps<K extends string> {
  meta: Record<K, BadgeMeta>
  code: K
}

export function StatusBadge<K extends string>({ meta, code }: StatusBadgeProps<K>) {
  const item = meta[code]
  return (
    <Badge variant={item.variant} title={code}>
      {item.label}
    </Badge>
  )
}
