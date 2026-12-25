import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import { CopyButton } from '@/components/copy-button'
import {
  ExplorationReportCard,
  ExplorationTimeline,
} from '@/components/exploration-evidence'
import { ExplorationQuestionPanel } from '@/components/exploration-question'
import { AttentionCountdown } from '@/components/exploration-task-summary'
import { ErrorAlert, LoadingState } from '@/components/feedback'
import { BrowserLivePanel } from '@/components/live-view'
import { PageHeader } from '@/components/page-header'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Spinner } from '@/components/ui/spinner'
import {
  canCancelRequest,
  canPauseRequest,
  canStartRequest,
  isTerminalRequest,
  requestExecutionSummary,
  requestStatusMeta,
  requestStopDetail,
  stopReasonMeta,
} from '@/lib/exploration'
import { formatMs, shortId } from '@/lib/format'

export const Route = createFileRoute('/explorations/tasks/$requestId')({
  component: ExplorationTaskRoute,
})

interface StartOutcome {
  kind: 'failed' | 'unknown'
  message: string
  queryError?: string
}

function ExplorationTaskRoute() {
  const { requestId } = Route.useParams()
  return <ExplorationTaskPage key={requestId} requestId={requestId} />
}

function ExplorationTaskPage({ requestId }: { requestId: string }) {
  const queryClient = useQueryClient()
  const [startPending, setStartPending] = useState(false)
  const startPendingRef = useRef(false)
  const requestQuery = useQuery({
    queryKey: ['exploration-request', requestId],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/exploration-requests/{request_id}', {
          params: { path: { request_id: requestId } },
        }),
      ),
    refetchInterval: (query) => {
      const data = query.state.data
      if (data && isTerminalRequest(data)) return false
      return 3_000
    },
    refetchIntervalInBackground: true,
  })
  const startOutcomeQuery = useQuery<StartOutcome | null>({
    queryKey: ['exploration-start-outcome', requestId],
    queryFn: () => null,
    staleTime: Infinity,
    initialData: null,
  })
  useEffect(
    () => () => {
      queryClient.setQueryData<StartOutcome | null>(
        ['exploration-start-outcome', requestId],
        null,
      )
    },
    [queryClient, requestId],
  )
  const fetchRequest = async () =>
    unwrap(
      await api.GET('/api/v1/exploration-requests/{request_id}', {
        params: { path: { request_id: requestId } },
      }),
    )
  const clearStartOutcome = () => {
    queryClient.setQueryData<StartOutcome | null>(
      ['exploration-start-outcome', requestId],
      null,
    )
  }
  async function reconcileStart(failure: unknown) {
    const message = formatApiError(failure)
    try {
      const latest = await fetchRequest()
      queryClient.setQueryData(['exploration-request', requestId], latest)
      if (latest.execution !== null || latest.result !== null) {
        clearStartOutcome()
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
  async function startThisRequest() {
    if (startPendingRef.current) return
    startPendingRef.current = true
    setStartPending(true)
    try {
      const started = await unwrap(
        await api.POST('/api/v1/exploration-requests/{request_id}/start', {
          params: { path: { request_id: requestId } },
        }),
      )
      queryClient.setQueryData(['exploration-request', started.id], started)
      clearStartOutcome()
      await queryClient.invalidateQueries({ queryKey: ['exploration-requests'] })
    } catch (error) {
      await reconcileStart(error)
    } finally {
      startPendingRef.current = false
      setStartPending(false)
    }
  }
  async function requeryStart() {
    if (startPendingRef.current) return
    startPendingRef.current = true
    setStartPending(true)
    const current = queryClient.getQueryData<StartOutcome | null>([
      'exploration-start-outcome',
      requestId,
    ])
    try {
      const latest = await fetchRequest()
      queryClient.setQueryData(['exploration-request', requestId], latest)
      if (latest.execution !== null || latest.result !== null) {
        clearStartOutcome()
      } else {
        queryClient.setQueryData<StartOutcome | null>(
          ['exploration-start-outcome', requestId],
          { kind: 'failed', message: current?.message ?? '启动失败' },
        )
      }
    } catch (queryError) {
      queryClient.setQueryData<StartOutcome | null>(
        ['exploration-start-outcome', requestId],
        {
          kind: 'unknown',
          message: current?.message ?? '启动失败',
          queryError: formatApiError(queryError),
        },
      )
    } finally {
      startPendingRef.current = false
      setStartPending(false)
    }
    await queryClient.invalidateQueries({ queryKey: ['exploration-requests'] })
  }
  const pauseMutation = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST('/api/v1/exploration-requests/{request_id}/pause', {
          params: { path: { request_id: requestId } },
        }),
      ),
    onSuccess: async (request) => {
      queryClient.setQueryData(['exploration-request', request.id], request)
      await queryClient.invalidateQueries({ queryKey: ['exploration-requests'] })
    },
  })
  const cancelMutation = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST('/api/v1/exploration-requests/{request_id}/cancel', {
          params: { path: { request_id: requestId } },
        }),
      ),
    onSuccess: async (request) => {
      queryClient.setQueryData(['exploration-request', request.id], request)
      await queryClient.invalidateQueries({ queryKey: ['exploration-requests'] })
    },
  })

  const request = requestQuery.data
  const execution = request?.execution ?? null
  const result = request?.result ?? null
  const startOutcome =
    request && (execution !== null || result !== null) ? null : startOutcomeQuery.data
  const explorationQuery = useQuery({
    queryKey: ['exploration', result?.id],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/explorations/{exploration_id}', {
          params: { path: { exploration_id: result!.id } },
        }),
      ),
    enabled: result !== null,
  })
  const active =
    execution !== null &&
    (execution.state === 'QUEUED' ||
      execution.state === 'RUNNING' ||
      execution.state === 'PAUSING')
  const terminal = request ? isTerminalRequest(request) : false
  const stopReason = result?.stop_reason ?? execution?.stop_reason ?? null
  const stopDetail = request ? requestStopDetail(request) : ''
  const sealed = result !== null
  const noResultTerminal =
    request !== null && !sealed && terminal && (execution?.state === 'FINISHED' || execution?.state === 'CANCELLED')

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="探索任务"
        description={
          <span className="inline-flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs">{requestId}</span>
            <CopyButton value={requestId} label="复制请求编号" />
            {request?.created_ms !== undefined && (
              <span className="text-xs text-muted-foreground">
                创建时间：{formatMs(request.created_ms)}
              </span>
            )}
          </span>
        }
        actions={
          <>
            <Button variant="outline" asChild>
              <Link to="/explorations">返回探索任务</Link>
            </Button>
            <Button variant="outline" asChild>
              <Link to="/explorations/new">新建探索</Link>
            </Button>
          </>
        }
      />

      {requestQuery.isPending && (
        <Card>
          <CardContent>
            <LoadingState label="加载探索任务…" />
          </CardContent>
        </Card>
      )}
      {requestQuery.isError && !request && (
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
          加载探索任务失败：{formatApiError(requestQuery.error)}
        </ErrorAlert>
      )}
      {requestQuery.isError && request && (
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
          刷新探索任务失败：{formatApiError(requestQuery.error)}
        </ErrorAlert>
      )}

      {request && (
        <>
          <Card>
            <CardHeader>
              <CardTitle className="flex flex-wrap items-center gap-2">
                {request.goal}
                <Badge variant={requestStatusMeta(request).variant}>
                  {requestStatusMeta(request).label}
                </Badge>
              </CardTitle>
              <CardDescription className="break-all font-mono text-xs">
                {request.url}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              {result && (
                <div className="flex flex-col gap-2 rounded-lg border p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">探索记录</span>
                    <Badge
                      variant={stopReasonMeta(result.stop_reason).variant}
                      title={result.stop_reason}
                    >
                      {stopReasonMeta(result.stop_reason).label}
                    </Badge>
                  </div>
                  {result.stop_reason !== 'GOAL_REACHED' && (
                    <p className="text-sm text-muted-foreground">
                      收到结果不代表目标达成，请打开探索记录核对发现与无法判定项。
                    </p>
                  )}
                  {stopDetail && <div className="text-xs text-muted-foreground">{stopDetail}</div>}
                  {explorationQuery.data && explorationQuery.data.missing_evidence.length > 0 && (
                    <ul className="flex list-disc flex-col gap-0.5 pl-4 text-xs text-muted-foreground">
                      {explorationQuery.data.missing_evidence.map((note, index) => (
                        <li key={`${index}-${note}`}>{note}</li>
                      ))}
                    </ul>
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

              {!result && execution && (
                <div className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">执行进度</span>
                    <Badge variant={requestStatusMeta(request).variant}>
                      {requestStatusMeta(request).label}
                    </Badge>
                    {stopReason && (
                      <Badge variant={stopReasonMeta(stopReason).variant} title={stopReason}>
                        {stopReasonMeta(stopReason).label}
                      </Badge>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {requestExecutionSummary(request)}
                  </div>
                  {request.attention?.kind === 'login' && (
                    <Alert className="border-warning/30">
                      <AlertTitle className="text-warning">等待登录</AlertTitle>
                      <AlertDescription>
                        <div className="flex flex-col gap-1">
                          <span>
                            当前探索已暂停自动操作并保留浏览器会话，请在下方实时画面接管登录。
                          </span>
                          <AttentionCountdown attention={request.attention} />
                        </div>
                      </AlertDescription>
                    </Alert>
                  )}
                  {request.attention?.kind === 'question' && (
                    <ExplorationQuestionPanel
                      key={request.attention.interaction_id ?? request.attention.expires_ms}
                      requestId={requestId}
                      attention={request.attention}
                    />
                  )}
                  {request.attention?.kind === 'manual' && (
                    <ExplorationQuestionPanel
                      key={request.attention.interaction_id ?? request.attention.expires_ms}
                      requestId={requestId}
                      attention={request.attention}
                      mode="manual"
                    />
                  )}
                  {execution.state === 'QUEUED' && (
                    <p className="text-sm text-muted-foreground">已进入排队，等待执行器领取。</p>
                  )}
                  {!request.attention && execution.state === 'RUNNING' && (
                    <p className="text-sm text-muted-foreground">
                      正在探索目标页面；可在下方观看实时画面、暂停或取消探索。
                    </p>
                  )}
                  {!request.attention && execution.state === 'PAUSING' && (
                    <p className="text-sm text-muted-foreground">
                      正在暂停自动操作并等待已派发动作结束；随后可继续、补充方向或接管页面。
                    </p>
                  )}
                  {execution.state === 'CANCELLING' && (
                    <p className="text-sm text-muted-foreground">
                      正在停止探索并保留已观察到的证据。
                    </p>
                  )}
                  {execution.state === 'FINISHED' && (
                    <p className="text-sm text-muted-foreground">
                      执行已结束但未收到结果。{stopDetail || '请查看停止原因或重做。'}
                    </p>
                  )}
                  {execution.state === 'CANCELLED' && (
                    <p className="text-sm text-muted-foreground">
                      探索已取消。{stopDetail || stopReasonMeta(stopReason ?? 'CANCELLED').label}
                    </p>
                  )}
                </div>
              )}

              {!result && !execution && (
                <div className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">已保存、未启动</span>
                    <Badge variant={requestStatusMeta(request).variant}>
                      {requestStatusMeta(request).label}
                    </Badge>
                  </div>
                  <p className="text-muted-foreground">
                    探索任务已保存但尚未启动，不会自动执行。刷新、后退或从列表打开都不会创建或启动探索任务；点击“开始探索”只会为本轮编号建立一次执行。
                  </p>
                </div>
              )}

              {startOutcome && (
                <ErrorAlert
                  action={
                    startOutcome.kind === 'failed' ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={
                          startPending || pauseMutation.isPending || cancelMutation.isPending
                        }
                        onClick={() => void startThisRequest()}
                      >
                        {startPending && <Spinner />}
                        重试
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={startPending}
                        onClick={() => void requeryStart()}
                      >
                        {startPending && <Spinner />}
                        重新查询
                      </Button>
                    )
                  }
                >
                  {startOutcome.kind === 'failed'
                    ? `启动探索失败：${startOutcome.message}。本次探索任务已保存但未启动，重试只启动本编号，不会重复创建。`
                    : `启动结果未确认：${startOutcome.message}${
                        startOutcome.queryError
                          ? `；查询探索任务状态失败：${startOutcome.queryError}`
                          : ''
                      }。请先重新查询本编号，确认未启动后再重试，不会重复创建。`}
                </ErrorAlert>
              )}

              {(pauseMutation.isError || cancelMutation.isError) && (
                <ErrorAlert
                  action={
                    request ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={pauseMutation.isPending || cancelMutation.isPending}
                        onClick={() => {
                          if (pauseMutation.isError) pauseMutation.mutate()
                          else cancelMutation.mutate()
                        }}
                      >
                        重试
                      </Button>
                    ) : undefined
                  }
                >
                  {pauseMutation.isError
                    ? `暂停探索失败：${formatApiError(pauseMutation.error)}`
                    : `取消探索失败：${formatApiError(cancelMutation.error)}`}
                </ErrorAlert>
              )}

              {request.retry_of_request_id && (
                <div className="text-xs text-muted-foreground">
                  重做自{' '}
                  <Link
                    to="/explorations/tasks/$requestId"
                    params={{ requestId: request.retry_of_request_id }}
                    className="font-mono underline-offset-4 hover:underline"
                  >
                    {shortId(request.retry_of_request_id)}
                  </Link>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                {canStartRequest(request) && (
                  <Button
                    type="button"
                    disabled={
                      startPending ||
                      cancelMutation.isPending ||
                      startOutcome?.kind === 'unknown'
                    }
                    onClick={() => void startThisRequest()}
                  >
                    {startPending && <Spinner />}
                    开始探索
                  </Button>
                )}
                {canPauseRequest(request) && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={pauseMutation.isPending || cancelMutation.isPending}
                    onClick={() => pauseMutation.mutate()}
                  >
                    {pauseMutation.isPending && <Spinner />}
                    暂停探索
                  </Button>
                )}
                {canCancelRequest(request) && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={cancelMutation.isPending}
                    onClick={() => cancelMutation.mutate()}
                  >
                    {cancelMutation.isPending && <Spinner />}
                    取消探索
                  </Button>
                )}
                {terminal && (
                  <Button variant="outline" asChild>
                    <Link to="/explorations/new" search={{ retry: requestId }}>
                      重做
                    </Link>
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>

          {result && explorationQuery.data && (
            <ExplorationReportCard exploration={explorationQuery.data} />
          )}
          {result && explorationQuery.isError && (
            <ErrorAlert
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void explorationQuery.refetch()}
                >
                  重试
                </Button>
              }
            >
              加载探索记录失败：{formatApiError(explorationQuery.error)}
            </ErrorAlert>
          )}

          {noResultTerminal && execution && (
            <Card data-partial-summary="true">
              <CardHeader>
                <CardTitle className="flex flex-wrap items-center gap-2">
                  未生成探索记录的执行摘要
                  <Badge variant={requestStatusMeta(request).variant}>
                    {requestStatusMeta(request).label}
                  </Badge>
                  {stopReason && (
                    <Badge variant={stopReasonMeta(stopReason).variant} title={stopReason}>
                      {stopReasonMeta(stopReason).label}
                    </Badge>
                  )}
                </CardTitle>
                <CardDescription>
                  本次执行没有生成探索记录，以下仅展示已有进度，不代表目标达成或复核通过。
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-3 text-sm">
                <div className="text-xs text-muted-foreground">
                  {requestExecutionSummary(request)}
                </div>
                <ul className="flex list-disc flex-col gap-1 pl-4 text-xs text-muted-foreground">
                  <li>无法判定：缺少探索记录与智能体结论。</li>
                  <li>
                    原因：{stopDetail || stopReasonMeta(stopReason ?? 'CANCELLED').label}
                    {stopReason ? `（${stopReason}）` : ''}
                  </li>
                </ul>
                {execution.progress.last_action && (
                  <div className="text-xs text-muted-foreground">
                    最近动作：{execution.progress.last_action}
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          {execution && (
            <ExplorationTimeline entries={execution.progress.timeline} />
          )}

          {execution && (
            <div id="browser-live">
              <BrowserLivePanel
                target={{ kind: 'explorationRequest', requestId }}
                active={active}
              />
            </div>
          )}
        </>
      )}
    </div>
  )
}
