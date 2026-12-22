import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { DownloadIcon } from 'lucide-react'
import { useRef, useState, type FormEvent } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { downloadJson } from '@/lib/download'
import {
  explorationRequestDownload,
  explorationRequestFile,
  newIdempotencyKey,
  parseHttpUrl,
  requestStatusMeta,
  reviewStatusMeta,
  stopReasonMeta,
} from '@/lib/exploration'
import { formatMs, shortId } from '@/lib/format'

type SaveExplorationRequest = components['schemas']['SaveExplorationRequest']

interface ExplorationNewSearch {
  request?: string
  target?: string
}

function urlWithinEntry(parsed: URL, entryUrl: string): boolean {
  try {
    const entry = new URL(entryUrl)
    if (parsed.origin !== entry.origin) return false
    const basePath = entry.pathname || '/'
    if (basePath === '/') return true
    const path = parsed.pathname || '/'
    if (basePath.endsWith('/')) return path.startsWith(basePath)
    return path === basePath || path.startsWith(`${basePath}/`)
  } catch {
    return false
  }
}

export const Route = createFileRoute('/explorations/new')({
  validateSearch: (search: Record<string, unknown>): ExplorationNewSearch => ({
    request:
      typeof search.request === 'string' && search.request.length > 0
        ? search.request
        : undefined,
    target:
      typeof search.target === 'string' && search.target.length > 0
        ? search.target
        : undefined,
  }),
  component: NewExplorationPage,
})

function NewExplorationPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const search = Route.useSearch()
  const requestId = search.request ?? null
  const [url, setUrl] = useState('')
  const [goal, setGoal] = useState('')
  const [targetId, setTargetId] = useState(search.target ?? '')
  const [urlError, setUrlError] = useState<string | null>(null)
  const [goalError, setGoalError] = useState<string | null>(null)
  const [targetError, setTargetError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [invalidated, setInvalidated] = useState(false)
  const seqRef = useRef(0)
  const attemptRef = useRef<{ body: string; key: string } | null>(null)
  const targetsQuery = useQuery({
    queryKey: ['browser-targets'],
    queryFn: async () => unwrap(await api.GET('/api/v1/browser-targets')),
  })
  const targets = targetsQuery.data?.items ?? []
  const hasTargets = targets.length > 0
  const selectedTarget = targets.find((item) => item.id === targetId) ?? null

  const requestQuery = useQuery({
    queryKey: ['exploration-request', requestId],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/exploration-requests/{request_id}', {
          params: { path: { request_id: requestId as string } },
        }),
      ),
    enabled: requestId !== null,
    refetchInterval: (query) => (query.state.data?.result == null ? 3_000 : false),
    refetchIntervalInBackground: true,
  })
  const current = requestId === null ? undefined : requestQuery.data
  const result = current?.result ?? null
  const showSaved = current !== undefined && !invalidated && !pending
  const apiUrl = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:8010'

  function markEdited() {
    seqRef.current += 1
    if (pending || requestId !== null) {
      setInvalidated(true)
      if (pending) setPending(false)
    }
    setSaveError(null)
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const parsed = parseHttpUrl(url)
    const trimmedGoal = goal.trim()
    const nextTargetError = hasTargets && selectedTarget === null ? '请选择授权站点' : null
    const nextUrlError =
      !url.trim()
        ? '请填写探索网址'
        : parsed === null
          ? '网址必须是有效的 http 或 https 地址，且不能包含账号或密码'
          : selectedTarget !== null && !urlWithinEntry(parsed, selectedTarget.entry_url)
            ? '网址必须位于所选站点的授权入口范围内'
            : null
    const nextGoalError = trimmedGoal.length === 0 ? '请填写探索目标' : null
    setTargetError(nextTargetError)
    setUrlError(nextUrlError)
    setGoalError(nextGoalError)
    if (nextTargetError) {
      document.getElementById('exploration-target')?.focus()
      return
    }
    if (nextUrlError) {
      document.getElementById('exploration-url')?.focus()
      return
    }
    if (nextGoalError) {
      document.getElementById('exploration-goal')?.focus()
      return
    }
    if (parsed === null) return
    const body: SaveExplorationRequest = {
      url: parsed.href,
      goal: trimmedGoal,
      authorized_origins: [parsed.origin],
      budget: {
        max_steps: 8,
        max_model_calls: 8,
        max_duration_ms: 120_000,
      },
      ...(selectedTarget ? { target_id: selectedTarget.id } : {}),
    }
    const bodyJson = JSON.stringify(body)
    if (!attemptRef.current || attemptRef.current.body !== bodyJson) {
      attemptRef.current = { body: bodyJson, key: newIdempotencyKey() }
    }
    const seq = ++seqRef.current
    setPending(true)
    setSaveError(null)
    if (requestId !== null) setInvalidated(true)
    try {
      const response = await unwrap(
        await api.POST('/api/v1/exploration-requests', {
          body,
          params: { header: { 'Idempotency-Key': attemptRef.current.key } },
        }),
      )
      if (seq !== seqRef.current) return
      queryClient.setQueryData(['exploration-request', response.id], response)
      attemptRef.current = null
      setPending(false)
      setInvalidated(false)
      setSaveError(null)
      void navigate({
        to: '/explorations/new',
        search: { request: response.id },
        replace: true,
      })
    } catch (error) {
      if (seq !== seqRef.current) return
      setPending(false)
      setSaveError(formatApiError(error))
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="探索网址"
        description="填写网址和目标保存请求，随后可在探索列表中按编号找回并查看是否收到对应结果。"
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
            授权来源自动取目标网址的来源。保存请求不会访问目标站点，也不会自动开始执行。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <FieldGroup className="grid gap-4">
              {hasTargets && (
                <Field data-invalid={targetError ? true : undefined}>
                  <FieldLabel htmlFor="exploration-target">授权站点</FieldLabel>
                  <NativeSelect
                    id="exploration-target"
                    className="w-full"
                    value={targetId}
                    aria-invalid={targetError ? true : undefined}
                    onChange={(event) => {
                      const nextId = event.target.value
                      markEdited()
                      setTargetId(nextId)
                      setTargetError(null)
                      setUrlError(null)
                      const nextTarget = targets.find((item) => item.id === nextId)
                      if (nextTarget) setUrl(nextTarget.entry_url)
                    }}
                  >
                    <NativeSelectOption value="">请选择授权站点</NativeSelectOption>
                    {targets.map((target) => (
                      <NativeSelectOption key={target.id} value={target.id}>
                        {target.name}（{target.login_mode === 'none' ? '免登录' : '手动登录'}）
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription>
                    只能填写所选站点入口范围内的网址，不能扩大授权来源。
                    {selectedTarget ? ` 授权入口：${selectedTarget.entry_url}` : ''}
                  </FieldDescription>
                  <FieldError>{targetError}</FieldError>
                </Field>
              )}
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
                    markEdited()
                    setUrl(event.target.value)
                    setUrlError(null)
                  }}
                />
                <FieldDescription>
                  只接受 http 或 https 地址。请勿在链接中附带访问令牌、账号或密码；含账号密码的地址会被拒绝。
                </FieldDescription>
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
                    markEdited()
                    setGoal(event.target.value)
                    setGoalError(null)
                  }}
                />
                <FieldDescription>用一句话说明希望用户完成什么或看到哪种结果。</FieldDescription>
                <FieldError>{goalError}</FieldError>
              </Field>
            </FieldGroup>
            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" disabled={pending}>
                {pending && <Spinner />}
                保存探索请求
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
          {invalidated && !pending && (
            <p role="status" className="mt-3 text-sm text-warning">
              网址或目标已更改，请重新保存请求。已保存的请求不会更新。
            </p>
          )}
          {saveError && (
            <div className="mt-3">
              <ErrorAlert>保存探索请求失败：{saveError}</ErrorAlert>
            </div>
          )}
        </CardContent>
      </Card>

      {requestId !== null && requestQuery.isPending && !current && (
        <LoadingState label="加载探索请求…" />
      )}
      {requestId !== null && requestQuery.isError && !current && (
        <ErrorAlert
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void requestQuery.refetch()}
            >
              重试
            </Button>
          }
        >
          加载探索请求失败：{formatApiError(requestQuery.error)}
        </ErrorAlert>
      )}

      {showSaved && current && (
        <Card>
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center gap-2">
              探索请求
              <Badge variant={requestStatusMeta(current).variant}>
                {requestStatusMeta(current).label}
              </Badge>
              <Badge variant="outline">{explorationRequestFile(current)}</Badge>
              {current.target_id && <Badge variant="outline">{current.target_id}</Badge>}
            </CardTitle>
            <CardDescription>
              请求只包含目标网址、目标、授权来源与预算上限，不含脚本或额外凭据。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="flex flex-col gap-1 rounded-lg border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs text-muted-foreground" title={current.id}>
                  {shortId(current.id)}
                </span>
                <CopyButton value={current.id} label="复制请求编号" />
                <span className="text-xs text-muted-foreground">
                  保存时间：{formatMs(current.created_ms)}
                </span>
              </div>
              <div className="break-all font-mono text-xs text-muted-foreground">
                {current.url}
              </div>
              <div className="text-sm">{current.goal}</div>
            </div>

            {result === null ? (
              <div className="flex flex-col gap-1 text-sm text-muted-foreground">
                <span>已保存，未开始：平台仅保存了请求，执行器尚未提交对应结果。</span>
                <span>结果提交后会按此请求编号显示在这里；当前不会访问目标站点。</span>
              </div>
            ) : (
              <div className="flex flex-col gap-2 rounded-lg border p-3">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span>已收到结果</span>
                  <Link
                    to="/explorations/$explorationId"
                    params={{ explorationId: result.id }}
                    className="rounded-sm font-mono text-xs underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                    title={result.id}
                  >
                    {shortId(result.id)}
                  </Link>
                  <CopyButton value={result.id} label="复制探索 ID" />
                  <Badge variant={stopReasonMeta(result.stop_reason).variant}>
                    {stopReasonMeta(result.stop_reason).label}
                  </Badge>
                  <Badge variant={reviewStatusMeta(result.latest_review ?? null).variant}>
                    {reviewStatusMeta(result.latest_review ?? null).label}
                  </Badge>
                </div>
                <div className="text-xs text-muted-foreground">
                  收到结果时间：{formatMs(result.created_ms)}
                </div>
                <div>
                  <Button asChild>
                    <Link
                      to="/explorations/$explorationId"
                      params={{ explorationId: result.id }}
                    >
                      打开探索记录并复核
                    </Link>
                  </Button>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                onClick={() =>
                  downloadJson(explorationRequestFile(current), explorationRequestDownload(current))
                }
              >
                <DownloadIcon />
                下载探索请求
              </Button>
              <CopyButton value={explorationRequestFile(current)} label="复制文件名" />
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">项目侧执行命令</span>
              <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">
                {`node runner/bin/explore.js --request ${explorationRequestFile(current)} --api-url ${apiUrl}`}
              </pre>
            </div>
            <details>
              <summary className="cursor-pointer text-xs text-muted-foreground">
                查看请求内容
              </summary>
              <pre className="mt-2 overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">
                {JSON.stringify(explorationRequestDownload(current), null, 2)}
              </pre>
            </details>
          </CardContent>
        </Card>
      )}

      {!showSaved && requestId === null && !pending && !saveError && (
        <Card>
          <CardHeader>
            <CardTitle>还没有已保存的探索请求</CardTitle>
            <CardDescription>
              填写网址和目标并保存后，可随时回来查看、下载该请求，并在收到结果后复核。
            </CardDescription>
          </CardHeader>
          <CardContent>
            <EmptyState title="等待填写网址与目标" compact />
          </CardContent>
        </Card>
      )}
    </div>
  )
}
