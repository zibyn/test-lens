import { useQuery, useQueryClient } from '@tanstack/react-query'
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
import { newIdempotencyKey, parseHttpUrl } from '@/lib/exploration'
import { shortId } from '@/lib/format'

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
  const [startError, setStartError] = useState<string | null>(null)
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
  })

  useEffect(() => {
    const original = retryQuery.data
    if (!retryId || !original || retryAppliedRef.current === retryId) return
    retryAppliedRef.current = retryId
    urlInitializedRef.current = true
    setUrl(original.url)
    setGoal(original.goal)
    setTargetId(original.target_id ?? '')
  }, [retryId, retryQuery.data])

  useEffect(() => {
    if (urlInitializedRef.current || retryId !== null) return
    if (!selectedTarget) return
    urlInitializedRef.current = true
    setUrl(selectedTarget.entry_url)
  }, [selectedTarget, retryId])

  const retryLoading = retryId !== null && retryQuery.isPending
  const canSubmit = hasTargets && !pending && !retryLoading

  function markEdited() {
    seqRef.current += 1
    urlInitializedRef.current = true
    savedRef.current = null
    if (pending) {
      busyRef.current = false
      setPending(false)
    }
    setCreateError(null)
    setStartError(null)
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

  async function submit() {
    if (busyRef.current) return
    const body = buildBody()
    if (body === null) return
    const bodyJson = JSON.stringify(body)
    const seq = ++seqRef.current
    busyRef.current = true
    setPending(true)
    setCreateError(null)
    setStartError(null)
    let requestId: string | null = null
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
      const started = await unwrap(
        await api.POST('/api/v1/exploration-requests/{request_id}/start', {
          params: { path: { request_id: requestId } },
        }),
      )
      if (seq !== seqRef.current) return
      queryClient.setQueryData(['exploration-request', started.id], started)
      savedRef.current = null
      void queryClient.invalidateQueries({ queryKey: ['exploration-requests'] })
      busyRef.current = false
      setPending(false)
      await navigate({
        to: '/explorations/tasks/$requestId',
        params: { requestId: started.id },
        replace: true,
      })
    } catch (error) {
      if (seq !== seqRef.current) return
      if (requestId === null) setCreateError(formatApiError(error))
      else setStartError(formatApiError(error))
    } finally {
      if (seq === seqRef.current) {
        busyRef.current = false
        setPending(false)
      }
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submit()
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="探索网址"
        description="选择已登记的隔离测试站点，填写目标后单击开始探索，进入任务工作台查看进度、实时画面与结果。"
        actions={
          <Button variant="outline" asChild>
            <Link to="/explorations">返回探索任务</Link>
          </Button>
        }
      />

      <Alert>
        <AlertTitle>探索会写入测试数据</AlertTitle>
        <AlertDescription>
          智能体会在所选站点内填写、提交或删除数据，仅用于已登记的隔离测试站点。无需先创建构建、测试集或用例。
        </AlertDescription>
      </Alert>

      {targetsQuery.isPending && (
        <Card>
          <CardContent>
            <LoadingState label="加载测试站点…" />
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
          加载测试站点失败：{formatApiError(targetsQuery.error)}
        </ErrorAlert>
      )}
      {targetsQuery.isSuccess && !hasTargets && (
        <Card>
          <CardHeader>
            <CardTitle>暂无可用站点</CardTitle>
            <CardDescription>
              当前部署没有配置可用的测试站点，无法开始探索。请先在部署侧配置隔离测试站点后再发起探索。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <EmptyState
              title="禁止启动探索"
              description="未配置站点时不能填写或启动任务；配置站点后可从首页或站点页进入。"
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
            <CardTitle>描述要探索的目标</CardTitle>
            <CardDescription>
              从站点进入会自动填入入口网址；可在入口范围内修改路径，不能扩大授权来源。
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="flex flex-col gap-4">
              <FieldGroup className="grid gap-4">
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
                      if (nextTarget) {
                        urlInitializedRef.current = true
                        setUrl(nextTarget.entry_url)
                      }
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
                    只能填写所选站点入口范围内的网址。
                    {selectedTarget ? ` 授权入口：${selectedTarget.entry_url}` : ''}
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
                    只接受 http 或 https 地址，且必须位于所选站点入口范围内。请勿在链接中附带访问令牌、账号或密码。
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
                  <FieldDescription>用一句话说明希望完成什么或看到哪种结果。</FieldDescription>
                  <FieldError>{goalError}</FieldError>
                </Field>
              </FieldGroup>
              {retryId && (
                <div className="text-xs text-muted-foreground">
                  正在重做请求{' '}
                  <Link
                    to="/explorations/tasks/$requestId"
                    params={{ requestId: retryId }}
                    className="font-mono underline-offset-4 hover:underline"
                  >
                    {shortId(retryId)}
                  </Link>
                  ；开始后会创建关联原记录的新任务。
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
                <span className="text-xs text-muted-foreground">
                  单击后会创建任务并启动一次执行；刷新或重复点击不会重复调度。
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
                  创建探索任务失败：{createError}
                </ErrorAlert>
              </div>
            )}
            {startError && (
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
                  启动探索失败：{startError}。原任务已保留，重试只会启动原编号，不会重复创建。
                </ErrorAlert>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  )
}
