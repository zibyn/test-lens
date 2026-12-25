import { Outlet, createFileRoute, useNavigate, useRouterState } from '@tanstack/react-router'
import { useEffect } from 'react'
import { LoadingState } from '@/components/feedback'

export const Route = createFileRoute('/targets')({ component: TargetsRoute })

function TargetsRoute() {
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  if (pathname !== '/targets' && pathname !== '/targets/') return <Outlet />
  return <TargetsRedirect />
}

function TargetsRedirect() {
  const navigate = useNavigate()
  useEffect(() => {
    void navigate({ to: '/systems', replace: true })
  }, [navigate])
  return <LoadingState label="正在打开被测对象…" />
}
