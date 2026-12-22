import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { ErrorAlert, LoadingState } from '@/components/feedback'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Spinner } from '@/components/ui/spinner'

type BrowserSessionRef = components['schemas']['BrowserSessionRef']

export type LiveViewTarget =
  | { kind: 'run'; runId: string }
  | { kind: 'explorationRequest'; requestId: string }

type LiveStatus =
  | 'connecting'
  | 'live'
  | 'waiting_login'
  | 'unavailable'
  | 'disconnected'
  | 'ended'

type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'success' | 'warning' | 'outline'

const STATUS_META: Record<LiveStatus, { label: string; variant: BadgeVariant }> = {
  connecting: { label: '连接中', variant: 'outline' },
  live: { label: '实时', variant: 'success' },
  waiting_login: { label: '等待登录', variant: 'warning' },
  unavailable: { label: '暂不可观看', variant: 'warning' },
  disconnected: { label: '断线', variant: 'destructive' },
  ended: { label: '会话结束', variant: 'secondary' },
}

interface Viewport {
  width: number
  height: number
}

interface FrameView {
  url: string
  seq: number
  viewport: Viewport
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function parseViewport(value: unknown): Viewport | null {
  const record = asRecord(value)
  if (!record) return null
  const width = record.width
  const height = record.height
  if (
    typeof width === 'number' &&
    Number.isInteger(width) &&
    width > 0 &&
    typeof height === 'number' &&
    Number.isInteger(height) &&
    height > 0
  ) {
    return { width, height }
  }
  return null
}

function mapWireState(value: unknown): LiveStatus | null {
  if (value === 'starting') return 'connecting'
  if (value === 'live') return 'live'
  if (value === 'waiting_login') return 'waiting_login'
  if (value === 'unavailable') return 'unavailable'
  if (value === 'ended') return 'ended'
  return null
}

function decodeFrame(base64: string, mediaType: string): Blob | null {
  try {
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
    return new Blob([bytes], { type: mediaType })
  } catch {
    return null
  }
}

function streamUrl(sessionId: string): string {
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws'
  return `${scheme}://${window.location.host}/api/v1/browser-sessions/${encodeURIComponent(sessionId)}/stream`
}

function LiveBrowserStream({ sessionId }: { sessionId: string }) {
  const [status, setStatus] = useState<LiveStatus>('connecting')
  const [viewport, setViewport] = useState<Viewport | null>(null)
  const [frame, setFrame] = useState<FrameView | null>(null)
  const [streamError, setStreamError] = useState<string | null>(null)
  const lastSeqRef = useRef(-1)
  const frameUrlRef = useRef<string | null>(null)

  useEffect(() => {
    let cancelled = false
    let socket: WebSocket | null = null
    let retryTimer: number | null = null
    let attempts = 0
    lastSeqRef.current = -1

    function revokeFrame() {
      if (frameUrlRef.current) {
        URL.revokeObjectURL(frameUrlRef.current)
        frameUrlRef.current = null
      }
    }

    function clearFrame() {
      revokeFrame()
      setFrame(null)
    }

    function connect() {
      if (cancelled) return
      setStatus('connecting')
      const ws = new WebSocket(streamUrl(sessionId))
      socket = ws
      ws.onopen = () => {
        attempts = 0
      }
      ws.onmessage = (event) => {
        if (cancelled || typeof event.data !== 'string') return
        let parsed: unknown
        try {
          parsed = JSON.parse(event.data)
        } catch {
          return
        }
        const message = asRecord(parsed)
        if (!message) return
        const nextViewport = parseViewport(message.viewport)
        if (nextViewport) setViewport(nextViewport)
        if (message.type === 'hello' || message.type === 'state') {
          const mapped = mapWireState(message.state)
          if (mapped) {
            setStatus(mapped)
            if (mapped !== 'live') clearFrame()
          }
          return
        }
        if (message.type === 'frame') {
          const seq = message.seq
          const data = message.data_base64
          const mediaType = message.media_type
          if (
            typeof seq !== 'number' ||
            !Number.isInteger(seq) ||
            seq <= lastSeqRef.current ||
            typeof data !== 'string' ||
            typeof mediaType !== 'string' ||
            mediaType !== 'image/jpeg'
          ) {
            return
          }
          const blob = decodeFrame(data, mediaType)
          if (!blob) return
          revokeFrame()
          const url = URL.createObjectURL(blob)
          frameUrlRef.current = url
          lastSeqRef.current = seq
          setFrame({
            url,
            seq,
            viewport: nextViewport ?? { width: 1280, height: 720 },
          })
          setStatus('live')
          setStreamError(null)
          return
        }
        if (message.type === 'error') {
          const text =
            typeof message.message === 'string' && message.message
              ? message.message
              : '实时画面出现错误'
          setStreamError(text)
        }
      }
      ws.onclose = (event) => {
        if (cancelled) return
        socket = null
        clearFrame()
        if (event.code === 4401 || event.code === 4404) {
          setStatus('ended')
          return
        }
        setStatus('disconnected')
        attempts += 1
        retryTimer = window.setTimeout(() => {
          retryTimer = null
          connect()
        }, Math.min(5000, 800 + attempts * 500))
      }
      ws.onerror = () => {
        // onclose handles reconnect or session-end state.
      }
    }

    connect()
    return () => {
      cancelled = true
      if (retryTimer !== null) window.clearTimeout(retryTimer)
      if (socket) {
        socket.onclose = null
        socket.onmessage = null
        socket.onerror = null
        socket.close()
      }
      revokeFrame()
    }
  }, [sessionId])

  const meta = STATUS_META[status]
  const showFrame = status === 'live' && frame !== null
  return (
    <Card data-session-id={sessionId} data-live-state={status}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          实时画面
          <Badge variant={meta.variant} data-testid="live-state-badge">
            {meta.label}
          </Badge>
          <Badge variant="outline">只读观看</Badge>
        </CardTitle>
        <CardDescription>
          画面仅通过同源受鉴权的内存帧转发，不写入日志、证据或历史；关闭本页不影响后台执行。
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {status === 'live' && frame && (
          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <span className="tabular-nums">帧 #{frame.seq}</span>
            <span className="tabular-nums">
              视口 {frame.viewport.width}×{frame.viewport.height}
            </span>
          </div>
        )}
        {status === 'connecting' && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner />
            <span>正在连接实时画面…</span>
          </div>
        )}
        {status === 'live' && !showFrame && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner />
            <span>等待首帧画面…</span>
          </div>
        )}
        {showFrame && (
          <img
            src={frame.url}
            alt="远程浏览器实时画面"
            className="w-full rounded-md border bg-muted"
          />
        )}
        {status === 'waiting_login' && (
          <Alert className="border-warning/30">
            <AlertTitle className="text-warning">等待登录</AlertTitle>
            <AlertDescription>
              当前为登录或敏感页面，实时画面已暂停；普通观看者不会看到登录画面。
            </AlertDescription>
          </Alert>
        )}
        {status === 'unavailable' && (
          <Alert className="border-warning/30">
            <AlertTitle className="text-warning">暂不可观看</AlertTitle>
            <AlertDescription>当前页面不在可观看范围，或画面暂时无法截取。</AlertDescription>
          </Alert>
        )}
        {status === 'disconnected' && (
          <Alert className="border-warning/30">
            <AlertTitle className="text-warning">断线</AlertTitle>
            <AlertDescription>
              实时连接已断开，正在尝试恢复同一任务；运行状态仍会继续刷新，可继续取消运行。当前不显示已过期的画面。
            </AlertDescription>
          </Alert>
        )}
        {status === 'ended' && (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary">会话结束</Badge>
              <Badge variant="outline">历史截图</Badge>
            </div>
            <p className="text-sm text-muted-foreground">
              浏览器会话已结束，不能恢复直播；历史截图请展开试验查看“步骤截图与媒体证据”。
            </p>
          </div>
        )}
        {streamError && (
          <p role="status" className="text-xs text-warning">
            {streamError}
          </p>
        )}
        {viewport && status !== 'live' && status !== 'ended' && (
          <p className="text-xs text-muted-foreground tabular-nums">
            视口 {viewport.width}×{viewport.height}
          </p>
        )}
      </CardContent>
    </Card>
  )
}

async function fetchSessionRef(target: LiveViewTarget): Promise<BrowserSessionRef> {
  if (target.kind === 'run') {
    return unwrap(
      await api.GET('/api/v1/runs/{run_id}/browser-session', {
        params: { path: { run_id: target.runId } },
      }),
    )
  }
  return unwrap(
    await api.GET('/api/v1/exploration-requests/{request_id}/browser-session', {
      params: { path: { request_id: target.requestId } },
    }),
  )
}

export function BrowserLivePanel({
  target,
  active,
}: {
  target: LiveViewTarget
  active: boolean
}) {
  const targetId = target.kind === 'run' ? target.runId : target.requestId
  const sessionQuery = useQuery({
    queryKey: ['browser-session', target.kind, targetId],
    queryFn: () => fetchSessionRef(target),
    enabled: active,
    retry: false,
    refetchInterval: () => (active ? 1_500 : false),
    refetchIntervalInBackground: true,
  })
  const endedDescription =
    target.kind === 'run'
      ? '浏览器会话已结束，不能恢复直播；历史截图请展开试验查看“步骤截图与媒体证据”。'
      : '探索会话已结束，不能恢复直播；历史截图请打开探索记录查看观察记录。'
  const waitingDescription =
    target.kind === 'run'
      ? '运行已开始，浏览器会话就绪后会自动显示实时画面。'
      : '探索已开始，浏览器会话就绪后会自动显示实时画面。'

  if (!active) {
    return (
      <Card data-live-state="ended">
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2">
            实时画面
            <Badge variant="secondary">会话结束</Badge>
            <Badge variant="outline">历史截图</Badge>
          </CardTitle>
          <CardDescription>实时画面只在执行期间提供，历史截图与证据保留在下方记录中。</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">{endedDescription}</p>
        </CardContent>
      </Card>
    )
  }

  const notFound =
    sessionQuery.isError &&
    isApiError(sessionQuery.error) &&
    (sessionQuery.error.status === 404 || sessionQuery.error.code === 'NOT_FOUND')

  if (notFound) {
    return (
      <Card data-live-state="waiting">
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2">
            实时画面
            <Badge variant="outline">等待会话</Badge>
            <Badge variant="outline">只读观看</Badge>
          </CardTitle>
          <CardDescription>关闭观看页面或暂时断网都不会影响后台执行。</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">{waitingDescription}</p>
        </CardContent>
      </Card>
    )
  }

  if (sessionQuery.isError) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>实时画面</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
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
            获取浏览器会话失败：{formatApiError(sessionQuery.error)}
          </ErrorAlert>
        </CardContent>
      </Card>
    )
  }

  if (sessionQuery.isPending || !sessionQuery.data) {
    return (
      <Card data-live-state="connecting">
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2">
            实时画面
            <Badge variant="outline">连接中</Badge>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <LoadingState label="正在查找活动浏览器会话…" />
        </CardContent>
      </Card>
    )
  }

  return <LiveBrowserStream key={sessionQuery.data.session_id} sessionId={sessionQuery.data.session_id} />
}
