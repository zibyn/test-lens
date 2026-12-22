import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { DownloadIcon } from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { BrowserLivePanel } from '@/components/live-view'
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
  executionStateMeta,
  explorationRequestDownload,
  explorationRequestFile,
  newIdempotencyKey,
  parseHttpUrl,
  requestExecutionSummary,
  requestStatusMeta,
  reviewStatusMeta,
  stopDetailText,
  stopReasonMeta,
} from '@/lib/exploration'
import { formatMs, shortId } from '@/lib/format'

type SaveExplorationRequest = components['schemas']['SaveExplorationRequest']

interface ExplorationNewSearch {
  request?: string
  target?: string
  retry?: string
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
    retry:
      typeof search.retry === 'string' && search.retry.length > 0
        ? search.retry
        : undefined,
  }),
  component: NewExplorationPage,
})

function NewExplorationPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const search = Route.useSearch()
  const requestId = search.request ?? null
  const retryId = search.retry ?? null
  const [url, setUrl] = useState('')
  const [goal, setGoal] = useState('')
  const [targetId, setTargetId] = useState(search.target ?? '')
  const [urlError, setUrlError] = useState<string | null>(null)
  const [goalError, setGoalError] = useState<string | null>(null)
  const [targetError, setTargetError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [actionPending, setActionPending] = useState(false)
  const [invalidated, setInvalidated] = useState(false)
  const seqRef = useRef(0)
  const attemptRef = useRef<{ body: string; key: string } | null>(null)
  const prefillRef = useRef<string | null>(null)
  const targetsQuery = useQuery({
    queryKey: ['browser-targets'],
    queryFn: async () => unwrap(await api.GET('/api/v1/browser-targets')),
  })
  const targets = targetsQuery.data?.items ?? []
  const hasTargets = targets.length > 0
  const selectedTarget = targets.find((item) => item.id === targetId) ?? null

  const retryQuery = useQuery({
    queryKey: ['exploration-request', retryId],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/exploration-requests/{request_id}', {
          params: { path: { request_id: retryId as string } },
        }),
      ),
    enabled: retryId !== null && requestId === null,
  })

  useEffect(() => {
    const original = retryQuery.data
    if (!retryId || !original || prefillRef.current === retryId) return
    prefillRef.current = retryId
    setUrl(original.url)
    setGoal(original.goal)
    setTargetId(original.target_id ?? '')
  }, [retryId, retryQuery.data])

  const requestQuery = useQuery({
    queryKey: ['exploration-request', requestId],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/exploration-requests/{request_id}', {
          params: { path: { request_id: requestId as string } },
        }),
      ),
    enabled: requestId !== null,
    refetchInterval: (query) => {
      const data = query.state.data
      if (data?.result != null) return false
      if (data?.status === 'STOPPED') return false
      return 3_000
    },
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
    setActionError(null)
  }

  function buildBody(): SaveExplorationRequest | null {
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
      return null
    }
    if (nextUrlError) {
      document.getElementById('exploration-url')?.focus()
      return null
    }
    if (nextGoalError) {
      document.getElementById('exploration-goal')?.focus()
      return null
    }
    if (parsed === null) return null
    return {
      url: parsed.href,
      goal: trimmedGoal,
      authorized_origins: [parsed.origin],
      budget: {
        max_steps: 8,
        max_model_calls: 8,
        max_duration_ms: 120_000,
      },
      ...(selectedTarget ? { target_id: selectedTarget.id } : {}),
      ...(retryId ? { retry_of_request_id: retryId } : {}),
    }
  }

  async function startRequest(id: string) {
    setActionPending(true)
    setActionError(null)
    try {
      const started = await unwrap(
        await api.POST('/api/v1/exploration-requests/{request_id}/start', {
          params: { path: { request_id: id } },
        }),
      )
      queryClient.setQueryData(['exploration-request', started.id], started)
      void queryClient.invalidateQueries({ queryKey: ['exploration-requests'] })
    } catch (error) {
      setActionError(formatApiError(error))
    } finally {
      setActionPending(false)
    }
  }

  async function cancelRequest(id: string) {
    setActionPending(true)
    setActionError(null)
    try {
      const cancelled = await unwrap(
        await api.POST('/api/v1/exploration-requests/{request_id}/cancel', {
          params: { path: { request_id: id } },
        }),
      )
      queryClient.setQueryData(['exploration-request', cancelled.id], cancelled)
      void queryClient.invalidateQueries({ queryKey: ['exploration-requests'] })
    } catch (error) {
      setActionError(formatApiError(error))
    } finally {
      setActionPending(false)
    }
  }

  async function saveRequest(startAfter: boolean) {
    if (startAfter && requestId !== null && !invalidated && current) {
      await startRequest(requestId)
      return
    }
    const body = buildBody()
    if (body === null) return
    const bodyJson = JSON.stringify(body)
    if (!attemptRef.current || attemptRef.current.body !== bodyJson) {
      attemptRef.current = { body: bodyJson, key: newIdempotencyKey() }
    }
    const seq = ++seqRef.current
    setPending(true)
    setSaveError(null)
    setActionError(null)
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
      if (startAfter) await startRequest(response.id)
    } catch (error) {
      if (seq !== seqRef.current) return
      setPending(false)
      setSaveError(formatApiError(error))
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void saveRequest(false)
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="探索网址"
        description="选择授权站点并填写网址和目标，点击开始探索由服务器浏览器与模型执行；也可仅保存请求或导出给项目侧 CLI。"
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
            授权来源自动取目标网址的来源。仅保存请求不会访问目标站点，也不会自动开始执行；只有显式点击“开始探索”才会建立唯一执行记录。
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
            {retryId && (
              <div className="text-xs text-muted-foreground">
                正在重做请求 <span className="font-mono">{shortId(retryId)}</span>；保存后将创建关联原记录的新请求。
              </div>
            )}
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="button"
                disabled={pending || actionPending}
                onClick={() => void saveRequest(true)}
              >
                {(pending || actionPending) && <Spinner />}
                开始探索
              </Button>
              <Button type="submit" variant="outline" disabled={pending || actionPending}>
                {pending && <Spinner />}
                保存探索请求
              </Button>
              <span className="text-xs text-muted-foreground">
                “保存探索请求”只保存不执行，保留项目侧 CLI 导出；已有正式任务？可直接到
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
          {actionError && (
            <div className="mt-3">
              <ErrorAlert>探索操作失败：{actionError}</ErrorAlert>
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
      {requestId !== null && requestQuery.isError && current && (
        <ErrorAlert>
          刷新探索进度失败：{formatApiError(requestQuery.error)}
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
              {current.retry_of_request_id && (
                <>
                  {' '}重做自
                  <Link
                    to="/explorations/new"
                    search={{ request: current.retry_of_request_id }}
                    className="ml-1 font-mono underline-offset-4 hover:underline"
                  >
                    {shortId(current.retry_of_request_id)}
                  </Link>
                </>
              )}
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

            {current.execution && (
              <div className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">执行摘要</span>
                  <Badge variant={executionStateMeta[current.execution.state].variant}>
                    {executionStateMeta[current.execution.state].label}
                  </Badge>
                  <span className="text-xs text-muted-foreground">
                    执行代次 {current.execution.epoch}
                  </span>
                  {current.execution.stop_reason && (
                    <Badge
                      variant={stopReasonMeta(current.execution.stop_reason).variant}
                      title={current.execution.stop_reason}
                    >
                      {stopReasonMeta(current.execution.stop_reason).label}
                    </Badge>
                  )}
                </div>
                <div className="text-xs text-muted-foreground">
                  {requestExecutionSummary(current)}
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  <span>创建：{formatMs(current.execution.created_ms)}</span>
                  {current.execution.started_ms !== null && (
                    <span>开始：{formatMs(current.execution.started_ms)}</span>
                  )}
                  {current.execution.dispatched_ms !== null && (
                    <span>派发：{formatMs(current.execution.dispatched_ms)}</span>
                  )}
                  {current.execution.lease_until_ms !== null && (
                    <span>租约至：{formatMs(current.execution.lease_until_ms)}</span>
                  )}
                  {current.execution.ended_ms !== null && (
                    <span>结束：{formatMs(current.execution.ended_ms)}</span>
                  )}
                </div>
                {current.execution.stop_detail && (
                  <div className="text-xs text-muted-foreground">
                    停止说明：
                    {stopDetailText(
                      current.execution.stop_detail,
                      current.execution.stop_reason,
                    ) || current.execution.stop_detail}
                  </div>
                )}
              </div>
            )}

            {current.execution && (
              <BrowserLivePanel
                target={{ kind: 'explorationRequest', requestId: current.id }}
                active={
                  current.execution.state === 'QUEUED' || current.execution.state === 'RUNNING'
                }
              />
            )}

            {result === null ? (
              current.execution ? (
                <div className="flex flex-col gap-1 text-sm text-muted-foreground">
                  {current.execution.state === 'QUEUED' && (
                    <span>已进入等待队列，Worker 领取后才会访问目标站点。</span>
                  )}
                  {current.execution.state === 'RUNNING' && (
                    <span>探索正在执行，可离开本页；进度和结果会保留在探索列表中。</span>
                  )}
                  {current.execution.state === 'CANCELLING' && (
                    <span>已记录停止意图，正在停止浏览器会话并保留已观察到的证据。</span>
                  )}
                  {current.execution.state === 'CANCELLED' && (
                    <span>
                      已停止：
                      {stopDetailText(
                        current.execution.stop_detail,
                        current.execution.stop_reason,
                      ) ||
                        current.execution.stop_reason ||
                        '未开始执行'}
                      。可点击“重做”创建关联的新请求。
                    </span>
                  )}
                  {current.execution.state === 'FINISHED' && (
                    <span>执行已结束但未收到结果，请查看停止说明或重做。</span>
                  )}
                </div>
              ) : (
                <div className="flex flex-col gap-1 text-sm text-muted-foreground">
                  <span>已保存，未开始：平台仅保存了请求，执行器尚未提交对应结果。</span>
                  <span>点击上方“开始探索”才会建立唯一执行记录；当前不会访问目标站点。</span>
                </div>
              )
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
                {current.execution?.stop_detail && (
                  <div className="text-xs text-muted-foreground">
                    停止说明：
                    {stopDetailText(
                      current.execution.stop_detail,
                      current.execution.stop_reason ?? result.stop_reason,
                    ) || current.execution.stop_detail}
                  </div>
                )}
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
              {current.execution &&
                (current.execution.state === 'QUEUED' ||
                  current.execution.state === 'RUNNING') && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={actionPending}
                    onClick={() => void cancelRequest(current.id)}
                  >
                    {actionPending && <Spinner />}
                    取消探索
                  </Button>
                )}
              {(current.status === 'STOPPED' || current.status === 'RESULT') && (
                <Button variant="outline" asChild>
                  <Link to="/explorations/new" search={{ retry: current.id }}>
                    重做
                  </Link>
                </Button>
              )}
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
              {current.execution ? (
                <p className="text-xs text-muted-foreground">
                  该请求已由托管探索接管，CLI 不能再次写入结果；仍可下载请求文件留档。
                </p>
              ) : (
                <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">
                  {`node runner/bin/explore.js --request ${explorationRequestFile(current)} --api-url ${apiUrl}`}
                </pre>
              )}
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
            <CardTitle>
              {retryId && retryQuery.isPending
                ? '加载原请求…'
                : '还没有已保存的探索请求'}
            </CardTitle>
            <CardDescription>
              填写网址和目标并保存后可随时回来查看、开始探索、下载该请求，并在收到结果后复核。
            </CardDescription>
          </CardHeader>
          <CardContent>
            {retryId && retryQuery.isPending ? (
              <LoadingState label="加载原请求内容…" />
            ) : (
              <EmptyState title="等待填写网址与目标" compact />
            )}
          </CardContent>
        </Card>
      )}
    </div>
  )
}
