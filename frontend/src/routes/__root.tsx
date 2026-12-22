import { Link, Outlet, createRootRoute } from '@tanstack/react-router'
import { Button } from '@/components/ui/button'

const navBase =
  'text-sm transition-colors rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50'
const navActive = 'font-medium text-foreground'
const navIdle = 'text-muted-foreground hover:text-foreground'

function RootLayout() {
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
