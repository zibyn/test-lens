import { useQuery } from '@tanstack/react-query'
import { api } from '@/api/client'
import type { components } from '@/api/schema'
import { Badge } from '@/components/ui/badge'

export type HealthResponse = components['schemas']['HealthResponse']

export const healthCheckLabels: Record<string, string> = {
  database: 'PostgreSQL',
  redis: 'Redis',
  storage: 'RustFS',
}

export function useHealthQuery(enabled: boolean) {
  return useQuery({
    queryKey: ['health'],
    queryFn: async (): Promise<HealthResponse> => {
      const { data, error } = await api.GET('/api/health')
      const body = data ?? error
      if (!body) {
        throw new Error('无法连接后端服务')
      }
      return body
    },
    enabled,
    retry: false,
    refetchInterval: enabled ? 10_000 : false,
  })
}

export function HealthCheckList({ checks }: { checks: HealthResponse['checks'] }) {
  return (
    <div>
      {Object.entries(checks).map(([name, check]) => (
        <div
          key={name}
          className="flex items-center justify-between border-b py-2.5 last:border-b-0"
        >
          <span className="text-sm">{healthCheckLabels[name] ?? name}</span>
          <div className="flex items-center gap-3">
            {check.detail && (
              <span className="max-w-md truncate text-xs text-muted-foreground">
                {check.detail}
              </span>
            )}
            <Badge
              variant={check.ok ? 'success' : 'destructive'}
              data-testid={`health-${name}-status`}
            >
              {check.ok ? '正常' : '异常'}
            </Badge>
          </div>
        </div>
      ))}
    </div>
  )
}
