import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, redirect, useNavigate } from '@tanstack/react-router'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { newIdempotencyKey, parseHttpUrl, supplementReasonOf } from '@/lib/exploration'
import { shortId } from '@/lib/format'

type SaveExplorationRequest = components['schemas']['SaveExplorationRequest']

interface ExplorationNewSearch {
  request?: string
  target?: string
  retry?: string
}

interface StartOutcome {
  kind: 'failed' | 'unknown'
  message: string
  queryError?: string
}

async function reconcileStartFailure(
  queryClient: QueryClient,
  requestId: string,
  failure: unknown,
) {
  const message = formatApiError(failure)
  try {
    const latest = await unwrap(
      await api.GET('/api/v1/exploration-requests/{request_id}', {
        params: { path: { request_id: requestId } },
      }),
    )
    queryClient.setQueryData(['exploration-request', requestId], latest)
    if (latest.execution !== null || latest.result !== null) {
      queryClient.setQueryData<StartOutcome | null>(
        ['exploration-start-outcome', requestId],
        null,
      )
    } else {
      queryClient.setQueryData<StartOutcome | null>(
        ['exploration-start-outcome', requestId],
        { kind: 'failed', message },
      )
    }
  } catch (queryError) {
    queryClient.setQueryData<StartOutcome | null>(
      ['exploration-start-outcome', requestId],
      { kind: 'unknown', message, queryError: formatApiError(queryError) },
    )
  }
  await queryClient.invalidateQueries({ queryKey: ['exploration-requests'] })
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
      typeof search.retry === 'string' && search.retry.length > 0 ? search.retry : undefined,
  }),
  beforeLoad: ({ search }) => {
    if (search.request) {
      throw redirect({
        to: '/explorations/tasks/$requestId',
        params: { requestId: search.request },
        replace: true,
      })
    }
  },
  component: NewExplorationRoute,
})

function NewExplorationRoute() {
  const search = Route.useSearch()
  return <NewExplorationPage search={search} />
}

function NewExplorationPage({ search }: { search: ExplorationNewSearch }) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const retryId = search.retry ?? null
  const [url, setUrl] = useState('')
  const [goal, setGoal] = useState('')
  const [targetId, setTargetId] = useState(search.target ?? '')
  const [urlError, setUrlError] = useState<string | null>(null)
  const [goalError, setGoalError] = useState<string | null>(null)
  const [targetError, setTargetError] = useState<string | null>(null)
  const [createError, setCreateError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const seqRef = useRef(0)
  const busyRef = useRef(false)
  const attemptRef = useRef<{ body: string; key: string } | null>(null)
  const savedRef = useRef<{ id: string; body: string } | null>(null)
  const urlInitializedRef = useRef(false)
  const retryAppliedRef = useRef<string | null>(null)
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
    enabled: retryId !== null,
    refetchOnMount: 'always',
  })
  const retryFresh = retryQuery.isSuccess && retryQuery.isFetchedAfterMount
  const retryRequest =
    retryFresh && retryQuery.data && retryQuery.data.id === retryId ? retryQuery.data : null
  const retryTarget = retryRequest?.target_id
    ? (targets.find((item) => item.id === retryRequest.target_id) ?? null)
    : null
  const retrySupplementReason = supplementReasonOf(retryRequest?.result?.latest_review)

  useEffect(() => {
    if (!retryId || !retryRequest || retryAppliedRef.current === retryId) return
    retryAppliedRef.current = retryId
    urlInitializedRef.current = true
    setUrl(retryRequest.url)
    setGoal(retryRequest.goal)
    setTargetId(retryRequest.target_id ?? '')
  }, [retryId, retryRequest])

  useEffect(() => {
    if (urlInitializedRef.current || retryId !== null) return
    if (!selectedTarget) return
    urlInitializedRef.current = true
    setUrl(selectedTarget.entry_url)
  }, [selectedTarget, retryId])

  const retryLoading = retryId !== null && !retryFresh && !retryQuery.isError
  const canSubmit = hasTargets && !pending && (retryId === null || retryFresh)

  function markEdited() {
    seqRef.current += 1
    urlInitializedRef.current = true
    savedRef.current = null
    if (pending) {
      busyRef.current = false
      setPending(false)
    }
    setCreateError(null)
  }

  function buildBody(): SaveExplorationRequest | null {
    const parsed = parseHttpUrl(url)
    const trimmedGoal = goal.trim()
    const nextTargetError = hasTargets && selectedTarget === null ? '请选择访问入口' : null
    const nextUrlError =
      !url.trim()
        ? '请填写探索网址'
        : parsed === null
          ? '网址必须是有效的 http 或 https 地址，且不能包含账号或密码'
          : selectedTarget !== null && !urlWithinEntry(parsed, selectedTarget.entry_url)
            ? '网址必须位于所选访问入口的授权范围内'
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
      ...(selectedTarget ? { target_id: selectedTarget.id } : {}),
      ...(retryId ? { retry_of_request_id: retryId } : {}),
    }
  }

  async function submit() {
    if (busyRef.current) return
    const body = buildBody()
    if (body === null) return
    const bodyJson = JSON.stringify(body)
    const seq = ++seqRef.current
    busyRef.current = true
    setPending(true)
    setCreateError(null)
    let requestId: string
    try {
      if (savedRef.current && savedRef.current.body === bodyJson) {
        requestId = savedRef.current.id
      } else {
        if (!attemptRef.current || attemptRef.current.body !== bodyJson) {
          attemptRef.current = { body: bodyJson, key: newIdempotencyKey() }
        }
        const created = await unwrap(
          await api.POST('/api/v1/exploration-requests', {
            body,
            params: { header: { 'Idempotency-Key': attemptRef.current.key } },
          }),
        )
        if (seq !== seqRef.current) return
        requestId = created.id
        savedRef.current = { id: created.id, body: bodyJson }
        attemptRef.current = null
        queryClient.setQueryData(['exploration-request', created.id], created)
        void queryClient.invalidateQueries({ queryKey: ['exploration-requests'] })
      }
      // Replace the form address with this round's stable task address immediately.
      await navigate({
        to: '/explorations/tasks/$requestId',
        params: { requestId },
        replace: true,
      })
      savedRef.current = null
      busyRef.current = false
      setPending(false)
    } catch (error) {
      if (seq !== seqRef.current) return
      setCreateError(formatApiError(error))
      busyRef.current = false
      setPending(false)
      return
    }
    // This explicit submit action drives the only start attempt for the round.
    try {
      const started = await unwrap(
        await api.POST('/api/v1/exploration-requests/{request_id}/start', {
          params: { path: { request_id: requestId } },
        }),
      )
      queryClient.setQueryData(['exploration-request', started.id], started)
      queryClient.setQueryData<StartOutcome | null>(
        ['exploration-start-outcome', requestId],
        null,
      )
      await queryClient.invalidateQueries({ queryKey: ['exploration-requests'] })
    } catch (error) {
      await reconcileStartFailure(queryClient, requestId, error)
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submit()
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="开始探索"
        description="先选择被测对象的访问入口、填写目标，网址会按入口地址自动填入。单击开始探索会立即进入本次探索任务编号，并由这次操作启动一次；刷新或重新打开不会重复创建或启动。"
        actions={
          <Button variant="outline" asChild>
            <Link to="/explorations">返回探索任务</Link>
          </Button>
        }
      />

      <Alert>
        <AlertTitle>探索会写入测试数据</AlertTitle>
        <AlertDescription>
          智能体会在所选访问入口对应的页面内填写、提交或删除数据，仅用于已登记的隔离测试入口。无需先创建被测版本、测试集或用例。
        </AlertDescription>
      </Alert>

      {targetsQuery.isPending && (
        <Card>
          <CardContent>
            <LoadingState label="加载访问入口…" />
          </CardContent>
        </Card>
      )}
      {targetsQuery.isError && (
        <ErrorAlert
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void targetsQuery.refetch()}
            >
              重试
            </Button>
          }
        >
          加载访问入口失败：{formatApiError(targetsQuery.error)}
        </ErrorAlert>
      )}
      {targetsQuery.isSuccess && !hasTargets && (
        <Card>
          <CardHeader>
            <CardTitle>暂无可用访问入口</CardTitle>
            <CardDescription>
              还没有为任何被测对象配置访问入口，无法开始探索。请先在被测对象页新增访问入口后再发起探索。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <EmptyState
              title="禁止启动探索"
              description="未配置访问入口时不能填写或启动探索任务；配置访问入口后可从首页或被测对象页进入。"
            />
            <div>
              <Button type="button" disabled>
                开始探索
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {targetsQuery.isSuccess && hasTargets && (
        <Card>
          <CardHeader>
            <CardTitle>选择访问入口并填写目标</CardTitle>
            <CardDescription>
              先选择被测对象的访问入口、填写目标，入口网址会自动填入；可在入口范围内修改路径，不能扩大授权来源。
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="flex flex-col gap-4">
              <FieldGroup className="grid gap-4">
                <Field data-invalid={targetError ? true : undefined}>
                  <FieldLabel htmlFor="exploration-target">访问入口</FieldLabel>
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
                      if (nextTarget) {
                        urlInitializedRef.current = true
                        setUrl(nextTarget.entry_url)
                      }
                    }}
                  >
                    <NativeSelectOption value="">请选择访问入口</NativeSelectOption>
                    {targets.map((target) => (
                      <NativeSelectOption key={target.id} value={target.id}>
                        {target.name}（
                        {target.login_mode === 'none'
                          ? '免登录'
                          : target.login_mode === 'auto'
                            ? '自动登录'
                            : '手动登录'}
                        ）
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription>
                    只能填写所选访问入口范围内的网址。
                    {selectedTarget ? ` 入口地址：${selectedTarget.entry_url}` : ''}
                  </FieldDescription>
                  <FieldError>{targetError}</FieldError>
                </Field>
                <Field data-invalid={urlError ? true : undefined}>
                  <FieldLabel htmlFor="exploration-url">网址</FieldLabel>
                  <Input
                    id="exploration-url"
                    type="url"
                    value={url}
                    placeholder={selectedTarget?.entry_url ?? 'https://'}
                    aria-invalid={urlError ? true : undefined}
                    autoComplete="off"
                    onChange={(event) => {
                      markEdited()
                      setUrl(event.target.value)
                      setUrlError(null)
                    }}
                  />
                  <FieldDescription>
                    只接受 http 或 https 地址，且必须位于所选访问入口范围内。请勿在链接中附带访问令牌、账号或密码。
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
                  <FieldDescription>
                    {retryId
                      ? '已载入原目标，可在授权范围内直接修改；仅提交你确认后的目标。'
                      : '用一句话说明希望完成什么或看到哪种结果。'}
                    请勿在目标中填写账号、密码或令牌。
                  </FieldDescription>
                  <FieldError>{goalError}</FieldError>
                </Field>
              </FieldGroup>
              {retryId && (
                <div
                  className="flex flex-col gap-2 rounded-lg border p-3 text-sm"
                  data-retry-source={retryId}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-muted-foreground">本轮来源</span>
                    <Link
                      to="/explorations/tasks/$requestId"
                      params={{ requestId: retryId }}
                      className="font-mono underline-offset-4 hover:underline"
                      title={retryId}
                    >
                      {shortId(retryId)}
                    </Link>
                    <span className="text-xs text-muted-foreground">
                      开始后会创建关联原记录的新探索任务。
                    </span>
                  </div>
                  {retryRequest && (
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="text-muted-foreground">原访问入口</span>
                      <span>
                        {retryTarget?.name ??
                          retryRequest.target_id ??
                          '未指定访问入口'}
                      </span>
                      <span className="text-muted-foreground">网址</span>
                      <span className="break-all font-mono">{retryRequest.url}</span>
                    </div>
                  )}
                  {retrySupplementReason && (
                    <div
                      className="flex flex-col gap-1 rounded-md border border-warning/30 p-3"
                      data-supplement-reason
                    >
                      <span className="text-xs text-muted-foreground">最近补证理由</span>
                      <p className="whitespace-pre-wrap">{retrySupplementReason}</p>
                      <span className="text-xs text-muted-foreground">
                        理由只在此处供确认补充目标，不会写入网址、目标或新请求。
                      </span>
                    </div>
                  )}
                </div>
              )}
              {retryLoading && <LoadingState label="加载原请求内容…" />}
              {retryId && retryQuery.isError && (
                <ErrorAlert
                  action={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void retryQuery.refetch()}
                    >
                      重试
                    </Button>
                  }
                >
                  加载原请求失败：{formatApiError(retryQuery.error)}
                </ErrorAlert>
              )}
              <div className="flex flex-wrap items-center gap-3">
                <Button type="submit" disabled={!canSubmit}>
                  {pending && <Spinner />}
                  开始探索
                </Button>
                {retryId && (
                  <Button type="button" variant="outline" asChild>
                    <Link
                      to="/explorations/tasks/$requestId"
                      params={{ requestId: retryId }}
                    >
                      取消重做
                    </Link>
                  </Button>
                )}
                <span className="text-xs text-muted-foreground">
                  单击后会立即进入本次探索任务地址，并仅由这次操作启动一次；刷新、后退或重复点击不会重复创建或调度。
                </span>
              </div>
            </form>
            {createError && (
              <div className="mt-3">
                <ErrorAlert
                  action={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={pending}
                      onClick={() => void submit()}
                    >
                      重试
                    </Button>
                  }
                >
                  创建探索任务失败：{createError}。保持当前内容在本页重试会沿用同一幂等键，只创建一个探索任务；修改内容后会按新提交创建。
                </ErrorAlert>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  )
}
