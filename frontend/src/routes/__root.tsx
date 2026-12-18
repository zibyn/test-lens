import { Link, Outlet, createRootRoute } from '@tanstack/react-router'

const navBase = 'text-sm transition-colors'
const navIdle = `${navBase} text-muted-foreground hover:text-foreground`
const navActive = `${navBase} font-medium text-foreground`

function RootLayout() {
  return (
    <div className="min-h-screen bg-background">
      <header className="border-b">
        <div className="mx-auto flex h-14 max-w-5xl items-center gap-6 px-4">
          <Link to="/" className="text-base font-semibold tracking-tight">
            Test Lens
          </Link>
          <nav className="flex items-center gap-4">
            <Link
              to="/"
              className={navIdle}
              activeOptions={{ exact: true }}
              activeProps={{ className: navActive }}
            >
              概览
            </Link>
            <Link to="/targets" className={navIdle} activeProps={{ className: navActive }}>
              目标
            </Link>
            <Link to="/suites" className={navIdle} activeProps={{ className: navActive }}>
              测试集
            </Link>
            <Link to="/runs" className={navIdle} activeProps={{ className: navActive }}>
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

export const Route = createRootRoute({ component: RootLayout })
