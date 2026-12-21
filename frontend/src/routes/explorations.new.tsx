import { useQuery } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { DownloadIcon } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { downloadJson } from '@/lib/download'
import { parseHttpUrl, type ExplorationListItem } from '@/lib/exploration'
import { formatMs, shortId } from '@/lib/format'

interface ExplorationRequest {
  kind: 'exploration'
  url: string
  goal: string
  authorized_origins: string[]
  budget: {
    max_steps: number
    max_model_calls: number
    max_duration_ms: number
  }
}

type Generation =
  | { status: 'initial' | 'changed' | 'pending' }
  | {
      status: 'ready'
      request: ExplorationRequest
      file: string
      startedMs: number
      baselineIds: ReadonlySet<string>
      stopped: boolean
    }

export const Route = createFileRoute('/explorations/new')({ component: NewExplorationPage })

const EXPLORATION_LIST_LIMIT = 100

function NewExplorationPage() {
  const [url, setUrl] = useState('')
  const [goal, setGoal] = useState('')
  const [urlError, setUrlError] = useState<string | null>(null)
  const [goalError, setGoalError] = useState<string | null>(null)
  const [generation, setGeneration] = useState<Generation>({ status: 'initial' })
  const ready = generation.status === 'ready' ? generation : null
  const waiting = ready !== null && !ready.stopped

  const explorations = useQuery({
    queryKey: ['explorations', { limit: EXPLORATION_LIST_LIMIT, source: 'exploration-wait' }],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/explorations', {
          params: { query: { limit: EXPLORATION_LIST_LIMIT } },
        }),
      ),
    enabled: ready !== null,
    refetchInterval: waiting ? 3_000 : false,
    refetchIntervalInBackground: true,
  })

  const found: ExplorationListItem | undefined =
    ready === null
      ? undefined
      : (explorations.data?.items ?? []).find(
          (item) =>
            !ready.baselineIds.has(item.id) &&
            item.goal === ready.request.goal &&
            item.url === ready.request.url,
        )
  const showWaiting = waiting && found === undefined
  const apiUrl = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:8010'

  async function snapshotExplorationIds(): Promise<Set<string>> {
    try {
      const list = await unwrap(
        await api.GET('/api/v1/explorations', {
          params: { query: { limit: EXPLORATION_LIST_LIMIT } },
        }),
      )
      return new Set(list.items.map((item) => item.id))
    } catch {
      return new Set((explorations.data?.items ?? []).map((item) => item.id))
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const parsed = parseHttpUrl(url)
    const trimmedGoal = goal.trim()
    const nextUrlError =
      !url.trim()
        ? '请填写探索网址'
        : parsed === null
          ? '网址必须是有效的 http 或 https 地址'
          : null
    const nextGoalError = trimmedGoal.length === 0 ? '请填写探索目标' : null
    setUrlError(nextUrlError)
    setGoalError(nextGoalError)
    if (nextUrlError) {
      document.getElementById('exploration-url')?.focus()
      return
    }
    if (nextGoalError) {
      document.getElementById('exploration-goal')?.focus()
      return
    }
    if (parsed === null) return
    const nextRequest: ExplorationRequest = {
      kind: 'exploration',
      url: parsed.href,
      goal: trimmedGoal,
      authorized_origins: [parsed.origin],
      budget: {
        max_steps: 8,
        max_model_calls: 8,
        max_duration_ms: 120_000,
      },
    }
    const pending = { status: 'pending' } as const
    setGeneration(pending)
    const baselineIds = await snapshotExplorationIds()
    const startedMs = Date.now()
    const stamp = new Date(startedMs).toISOString().replace(/[-:.TZ]/g, '')
    setGeneration((current) => {
      if (current !== pending) return current
      return {
        status: 'ready',
        request: nextRequest,
        file: `explore-${stamp}.json`,
        startedMs,
        baselineIds,
        stopped: false,
      }
    })
  }

  function invalidateRequest() {
    if (generation.status !== 'initial') setGeneration({ status: 'changed' })
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="探索网址"
        description="填写网址和目标，下载请求后在项目中执行。结果提交后可在这里复核。"
        actions={
          <Button variant="outline" asChild>
            <Link to="/explorations">返回探索记录</Link>
          </Button>
        }
      />

      <Card>
        <CardHeader>
          <CardTitle>描述要探索的页面</CardTitle>
          <CardDescription>
            授权来源自动取目标网址的来源；动作范围、预算与浏览器隔离由本地受限执行器约束。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} onChange={invalidateRequest} className="flex flex-col gap-4">
            <FieldGroup className="grid gap-4">
              <Field data-invalid={urlError ? true : undefined}>
                <FieldLabel htmlFor="exploration-url">网址</FieldLabel>
                <Input
                  id="exploration-url"
                  type="url"
                  value={url}
                  placeholder={`${apiUrl}/`}
                  aria-invalid={urlError ? true : undefined}
                  autoComplete="off"
                  onChange={(event) => {
                    setUrl(event.target.value)
                    setUrlError(null)
                  }}
                />
                <FieldDescription>只接受 http 或 https 地址，且需在授权范围内。</FieldDescription>
                <FieldError>{urlError}</FieldError>
              </Field>
              <Field data-invalid={goalError ? true : undefined}>
                <FieldLabel htmlFor="exploration-goal">目标</FieldLabel>
                <Textarea
                  id="exploration-goal"
                  value={goal}
                  placeholder="展开工作台健康检查，查看 PostgreSQL、Redis 和 RustFS 的状态"
                  aria-invalid={goalError ? true : undefined}
                  onChange={(event) => {
                    setGoal(event.target.value)
                    setGoalError(null)
                  }}
                />
                <FieldDescription>用一句话说明希望用户完成什么或看到哪种结果。</FieldDescription>
                <FieldError>{goalError}</FieldError>
              </Field>
            </FieldGroup>
            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" disabled={generation.status === 'pending'}>
                {generation.status === 'pending' && <Spinner />}
                生成探索请求
              </Button>
              <span className="text-xs text-muted-foreground">
                已有正式任务？可直接到
                <Link to="/runs" className="ml-1 underline-offset-4 hover:underline">
                  运行回归
                </Link>
                选择。
              </span>
            </div>
          </form>
          {generation.status === 'changed' && (
            <p role="status" className="mt-3 text-sm text-warning">
              网址或目标已更改，请重新生成并下载请求。已下载的文件不会更新。
            </p>
          )}
        </CardContent>
      </Card>

      {ready && (
        <Card>
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center gap-2">
              受限探索请求
              <Badge variant="outline">{ready.file}</Badge>
            </CardTitle>
            <CardDescription>
              请求只包含目标网址、目标、授权来源与预算上限，不含脚本或额外凭据。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" onClick={() => downloadJson(ready.file, ready.request)}>
                <DownloadIcon />
                下载探索请求
              </Button>
              <CopyButton value={ready.file} label="复制文件名" />
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">项目侧执行命令</span>
              <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">
                {`node runner/bin/explore.js --request ${ready.file} --api-url ${apiUrl}`}
              </pre>
            </div>
            <details>
              <summary className="cursor-pointer text-xs text-muted-foreground">
                查看请求内容
              </summary>
              <pre className="mt-2 overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">
                {JSON.stringify(ready.request, null, 2)}
              </pre>
            </details>
          </CardContent>
        </Card>
      )}

      {ready && (
        <Card>
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center gap-2">
              执行结果
              {showWaiting && <Badge variant="secondary">等待结果</Badge>}
              {found && <Badge variant="success">已收到探索记录</Badge>}
              {ready.stopped && !found && <Badge variant="outline">已停止等待</Badge>}
            </CardTitle>
            <CardDescription>
              生成请求不会启动执行器。请在项目根目录运行上方命令。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {showWaiting && (
              <>
                <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
                  <Spinner />
                  <span>
                    从 {formatMs(ready.startedMs)} 开始等待执行器提交结果。
                  </span>
                </div>
                <div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setGeneration({ ...ready, stopped: true })}
                  >
                    停止等待
                  </Button>
                </div>
              </>
            )}
            {ready.stopped && !found && (
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-sm text-muted-foreground">
                  已停止等待。执行器稍后提交的记录仍会出现在探索列表中。
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setGeneration({ ...ready, stopped: false })}
                >
                  重新等待结果
                </Button>
              </div>
            )}
            {explorations.isError && (
              <ErrorAlert
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void explorations.refetch()}
                  >
                    重试
                  </Button>
                }
              >
                查询探索结果失败：{formatApiError(explorations.error)}
              </ErrorAlert>
            )}
            {found && (
              <div className="flex flex-col gap-2 rounded-lg border p-3">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span>已收到探索记录</span>
                  <span className="font-mono text-xs text-muted-foreground">
                    {shortId(found.id)}
                  </span>
                  <Badge variant="secondary">{found.steps_count} 步</Badge>
                  <Badge variant={found.missing_evidence_count > 0 ? 'warning' : 'outline'}>
                    缺证 {found.missing_evidence_count}
                  </Badge>
                </div>
                <div>
                  <Button asChild>
                    <Link
                      to="/explorations/$explorationId"
                      params={{ explorationId: found.id }}
                    >
                      打开探索记录并复核
                    </Link>
                  </Button>
                </div>
              </div>
            )}
            {!found && ready.stopped && (
              <EmptyState title="尚未收到匹配的探索记录" compact />
            )}
          </CardContent>
        </Card>
      )}

      {generation.status === 'initial' && (
        <Card>
          <CardHeader>
            <CardTitle>还没有可执行的探索请求</CardTitle>
            <CardDescription>
              先填写网址和目标；执行器未连接时可以下载受限请求，稍后在项目侧运行并导回结果。
            </CardDescription>
          </CardHeader>
          <CardContent>
            <EmptyState title="等待填写网址与目标" compact />
          </CardContent>
        </Card>
      )}

      {waiting && explorations.isPending && <LoadingState label="查询探索结果…" />}
    </div>
  )
}
