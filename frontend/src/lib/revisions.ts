export interface RevisionRef {
  id: string
  rev: number
}

export function groupRevisions<T extends RevisionRef>(items: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const group = groups.get(item.id)
    if (group) {
      group.push(item)
    } else {
      groups.set(item.id, [item])
    }
  }
  for (const group of groups.values()) {
    group.sort((a, b) => b.rev - a.rev)
  }
  return groups
}

export function latestRevOf(items: readonly RevisionRef[]): number | null {
  let latest: number | null = null
  for (const item of items) {
    if (latest === null || item.rev > latest) {
      latest = item.rev
    }
  }
  return latest
}
