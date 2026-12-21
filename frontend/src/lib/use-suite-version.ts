import { useQuery } from '@tanstack/react-query'
import { api, unwrap } from '@/api/client'

export function useSuiteVersion(suiteId: string, version: number) {
  return useQuery({
    queryKey: ['suites', suiteId, 'versions', version],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/suites/{suite_id}/versions/{version}', {
          params: { path: { suite_id: suiteId, version } },
        }),
      ),
    enabled: suiteId !== '' && version > 0,
  })
}
