import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Outlet, createRootRoute, useNavigate, useRouterState } from '@tanstack/react-router'
import { LogOutIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, clearClientSession, formatApiError, setCsrfToken, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { ErrorAlert, LoadingState } from '@/components/feedback'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'

type Session = components['schemas']['Session']

const navBase =
  'text-sm transition-colors rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50'
const navActive = 'font-medium text-foreground'
const navIdle = 'text-muted-foreground hover:text-foreground'

function RootLayout() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const [loggingOut, setLoggingOut] = useState(false)

  const sessionQuery = useQuery({
    queryKey: ['session'],
    queryFn: async () => {
      const result = await api.GET('/api/v1/session')
      if (result.response.status === 401) {
        setCsrfToken(null)
        return null
      }
      const session = await unwrap(result)
      setCsrfToken(session.csrf_token ?? null)
      return session
    },
    retry: false,
    staleTime: 30_000,
    enabled: pathname !== '/selftest',
  })

  useEffect(() => {
    function handleSessionEnded() {
      queryClient.setQueryData<Session | null>(['session'], null)
    }
    window.addEventListener('test-lens:session-ended', handleSessionEnded)
    return () => window.removeEventListener('test-lens:session-ended', handleSessionEnded)
  }, [queryClient])

  const signedOut =
    !sessionQuery.isPending && !sessionQuery.isError && !sessionQuery.data && pathname !== '/login'

  useEffect(() => {
    if (!signedOut) return
    void navigate({ to: '/login', search: {}, replace: true })
  }, [navigate, signedOut])

  async function handleLogout() {
    setLoggingOut(true)
    try {
      await api.DELETE('/api/v1/session')
    } catch {
      // Local state is still cleared even when the server is unreachable.
    } finally {
      clearClientSession()
      queryClient.clear()
      queryClient.setQueryData<Session | null>(['session'], null)
      setLoggingOut(false)
      await navigate({ to: '/login' })
    }
  }

  if (pathname === '/selftest') {
    return (
      <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center px-4 py-8">
        <Outlet />
      </main>
    )
  }

  if (sessionQuery.isPending) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <LoadingState label="正在校验登录状态…" />
      </div>
    )
  }

  if (sessionQuery.isError) {
    return (
      <div className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-4 px-4">
        <ErrorAlert
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void sessionQuery.refetch()}
            >
              重试
            </Button>
          }
        >
          无法校验登录状态：{formatApiError(sessionQuery.error)}
        </ErrorAlert>
      </div>
    )
  }

  const session = sessionQuery.data
  if (!session) {
    if (pathname === '/login') {
      return (
        <main className="mx-auto flex min-h-screen max-w-5xl items-center justify-center px-4 py-8">
          <Outlet />
        </main>
      )
    }
    return null
  }

  return (
    <div className="min-h-screen bg-background">
      <header className="border-b">
        <div className="mx-auto flex min-h-14 max-w-5xl flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3 sm:py-0">
          <Link to="/" aria-label="见微 TestLens 首页" className="flex items-center gap-2">
            <img src="/favicon.svg" alt="" aria-hidden="true" className="size-6 rounded-md" />
            <span className="text-base font-semibold tracking-tight">见微</span>
            <span className="text-sm text-muted-foreground">TestLens</span>
          </Link>
          <nav className="flex w-full items-center justify-between gap-2 whitespace-nowrap sm:w-auto sm:gap-4" aria-label="主导航">
            <Link
              to="/"
              className={navBase}
              activeOptions={{ exact: true }}
              activeProps={{ className: navActive }}
              inactiveProps={{ className: navIdle }}
            >
              概览
            </Link>
            <Link
              to="/explorations"
              className={navBase}
              activeProps={{ className: navActive }}
              inactiveProps={{ className: navIdle }}
            >
              探索
            </Link>
            <Link
              to="/targets"
              className={navBase}
              activeProps={{ className: navActive }}
              inactiveProps={{ className: navIdle }}
            >
              站点
            </Link>
            <Link
              to="/systems"
              className={navBase}
              activeProps={{ className: navActive }}
              inactiveProps={{ className: navIdle }}
            >
              被测系统
            </Link>
            <Link
              to="/suites"
              className={navBase}
              activeProps={{ className: navActive }}
              inactiveProps={{ className: navIdle }}
            >
              测试集
            </Link>
            <Link
              to="/runs"
              className={navBase}
              activeProps={{ className: navActive }}
              inactiveProps={{ className: navIdle }}
            >
              运行
            </Link>
          </nav>
          <div className="ml-auto flex items-center gap-2 text-sm">
            <span className="text-muted-foreground" data-testid="current-user">
              {session.user.username}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loggingOut}
              onClick={() => void handleLogout()}
            >
              {loggingOut ? <Spinner /> : <LogOutIcon />}
              退出登录
            </Button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-4 py-8">
        <Outlet />
      </main>
    </div>
  )
}

function NotFoundPage() {
  return (
    <div className="flex flex-col items-center justify-center gap-4 py-20 text-center">
      <p className="font-mono text-sm text-muted-foreground">404</p>
      <h1 className="text-2xl font-semibold tracking-tight">页面不存在</h1>
      <p className="max-w-md text-sm text-muted-foreground">
        这个地址没有对应的页面，可能是链接有误或页面已移动。
      </p>
      <div className="flex items-center gap-2">
        <Button asChild>
          <Link to="/">返回概览</Link>
        </Button>
        <Button variant="outline" asChild>
          <Link to="/runs">查看运行</Link>
        </Button>
      </div>
    </div>
  )
}

export const Route = createRootRoute({
  component: RootLayout,
  notFoundComponent: NotFoundPage,
})
