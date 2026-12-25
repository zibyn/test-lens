import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type CompositionEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { ErrorAlert, LoadingState } from '@/components/feedback'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'

type BrowserSessionRef = components['schemas']['BrowserSessionRef']
type BrowserLoginState = components['schemas']['BrowserLoginState']

export type LiveViewTarget =
  | { kind: 'run'; runId: string }
  | { kind: 'explorationRequest'; requestId: string }

type LiveStatus =
  | 'connecting'
  | 'live'
  | 'waiting_login'
  | 'controlling'
  | 'unavailable'
  | 'disconnected'
  | 'ended'

type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'success' | 'warning' | 'outline'

const STATUS_META: Record<LiveStatus, { label: string; variant: BadgeVariant }> = {
  connecting: { label: '连接中', variant: 'outline' },
  live: { label: '实时', variant: 'success' },
  waiting_login: { label: '等待登录', variant: 'warning' },
  controlling: { label: '正在控制登录', variant: 'warning' },
  unavailable: { label: '暂不可观看', variant: 'warning' },
  disconnected: { label: '断线', variant: 'destructive' },
  ended: { label: '会话结束', variant: 'secondary' },
}

const TEXT_FLUSH_MS = 25
const TEXT_BUFFER_MAX = 128
const TEXT_MESSAGE_MAX = 256

const SPECIAL_KEYS = new Set([
  'Enter',
  'Tab',
  'Backspace',
  'Delete',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
])

const CONTROL_ERROR_CODES = new Set([
  'CONTROLLER_BUSY',
  'CONTROLLER_NOT_ACTIVE',
  'CONTROL_GENERATION_CONFLICT',
  'CONTROL_EXPIRED',
  'LOGIN_EXPIRED',
  'LOGIN_NOT_CONTROLLING',
  'LOGIN_STATE_CONFLICT',
  'LOGIN_ALREADY_VERIFIED',
  'LOGIN_VERIFYING',
  'LOGIN_POLICY_MISSING',
  'LOGIN_REQUIRED',
  'SENSITIVE_PAGE',
  'OUT_OF_SCOPE_ORIGIN',
  'DENIED_PATH',
  'NETWORK_OUT_OF_SCOPE',
  'PAGE_NOT_ALLOWED',
  'SITE_NOT_ALLOWED',
  'CONTROL_REVOKE_FAILED',
  'MANUAL_NOT_CONTROLLING',
  'MANUAL_CONTROL_ACTIVE',
  'RECONNECT_PENDING',
  'RECONNECT_EXPIRED',
  'IDENTITY_MISMATCH',
  'WORKSPACE_MISMATCH',
  'LOGIN_INCOMPLETE',
  'IDENTITY_UNVERIFIABLE',
  'LOGIN_STILL_REQUIRED',
  'NOT_FOUND',
  'LOGIN_NOT_ACTIVE',
])

interface Viewport {
  width: number
  height: number
}

interface FrameView {
  url: string
  seq: number
  viewport: Viewport
}

interface ControllerState {
  generation: number
  expiresMs: number
  waitExpiresMs: number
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
  if (value === 'controlling') return 'controlling'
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

function serverClockOffset(ref: BrowserLoginState | null): number | null {
  if (!ref) return null
  const deadline = Math.min(ref.wait_expires_ms, ref.total_deadline_ms)
  if (!Number.isFinite(deadline) || !Number.isFinite(ref.remaining_ms) || ref.remaining_ms <= 0) {
    return null
  }
  return deadline - ref.remaining_ms - Date.now()
}

function remainingText(ms: number | null | undefined): string {
  if (typeof ms !== 'number') return ''
  return `${Math.max(0, Math.ceil(ms / 1000))} 秒`
}

function toViewportPoint(
  clientX: number,
  clientY: number,
  rect: DOMRect,
  viewport: Viewport,
): { x: number; y: number } | null {
  if (rect.width <= 0 || rect.height <= 0) return null
  return {
    x: Math.min(
      viewport.width - 1,
      Math.max(0, Math.round(((clientX - rect.left) * viewport.width) / rect.width)),
    ),
    y: Math.min(
      viewport.height - 1,
      Math.max(0, Math.round(((clientY - rect.top) * viewport.height) / rect.height)),
    ),
  }
}

function LiveBrowserStream({
  sessionId,
  loginSupported,
  loginRef,
  manualRef,
  clockOffset,
}: {
  sessionId: string
  loginSupported: boolean
  loginRef: BrowserLoginState | null
  manualRef: BrowserLoginState | null
  clockOffset: number
}) {
  const [status, setStatus] = useState<LiveStatus>('connecting')
  const [viewport, setViewport] = useState<Viewport | null>(null)
  const [frame, setFrame] = useState<FrameView | null>(null)
  const [streamError, setStreamError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [controller, setController] = useState<ControllerState | null>(null)
  const [controlMode, setControlMode] = useState<'login' | 'manual' | null>(null)
  const [pendingAction, setPendingAction] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const lastSeqRef = useRef(-1)
  const frameUrlRef = useRef<string | null>(null)
  const socketRef = useRef<WebSocket | null>(null)
  const roleRef = useRef<'viewer' | 'controller'>('viewer')
  const controlModeRef = useRef<'login' | 'manual' | null>(null)
  const manualRefLatest = useRef<BrowserLoginState | null>(manualRef)
  const wasControllerRef = useRef(false)
  const inputSeqRef = useRef(0)
  const controllerRef = useRef<ControllerState | null>(null)
  const pendingTextRef = useRef('')
  const flushTimerRef = useRef<number | null>(null)
  const composingRef = useRef(false)
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const clockOffsetRef = useRef(clockOffset)

  useEffect(() => {
    clockOffsetRef.current = clockOffset
  }, [clockOffset])

  const controlling = controller !== null && roleRef.current === 'controller'
  const controlExpired =
    controlling && controller !== null && controller.expiresMs <= now
  const activeControlling = controlling && !controlExpired

  function clearPendingText() {
    pendingTextRef.current = ''
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current)
      flushTimerRef.current = null
    }
  }

  function controlAllowsInput(): boolean {
    const current = controllerRef.current
    return (
      roleRef.current === 'controller' &&
      current !== null &&
      current.expiresMs > Date.now()
    )
  }

  function clearLocalControl() {
    roleRef.current = 'viewer'
    controlModeRef.current = null
    wasControllerRef.current = false
    inputSeqRef.current = 0
    controllerRef.current = null
    clearPendingText()
    setController(null)
    setControlMode(null)
    setPendingAction(null)
  }

  function sendRawInput(
    kind: 'click' | 'key' | 'text' | 'scroll',
    fields: Record<string, unknown>,
  ): boolean {
    const socket = socketRef.current
    if (!socket || socket.readyState !== WebSocket.OPEN || !controlAllowsInput()) {
      return false
    }
    inputSeqRef.current += 1
    socket.send(JSON.stringify({ type: 'input', kind, seq: inputSeqRef.current, ...fields }))
    return true
  }

  function flushPendingText() {
    const text = pendingTextRef.current
    pendingTextRef.current = ''
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current)
      flushTimerRef.current = null
    }
    if (!text) return
    for (let start = 0; start < text.length; start += TEXT_MESSAGE_MAX) {
      if (!sendRawInput('text', { text: text.slice(start, start + TEXT_MESSAGE_MAX) })) break
    }
  }

  function queueText(text: string) {
    if (!text || !controlAllowsInput()) return
    pendingTextRef.current += text
    if (pendingTextRef.current.length >= TEXT_BUFFER_MAX) {
      flushPendingText()
      return
    }
    if (flushTimerRef.current === null) {
      flushTimerRef.current = window.setTimeout(() => {
        flushTimerRef.current = null
        flushPendingText()
      }, TEXT_FLUSH_MS)
    }
  }

  function sendInput(kind: 'click' | 'key' | 'scroll', fields: Record<string, unknown>) {
    flushPendingText()
    sendRawInput(kind, fields)
  }

  function pasteText(text: string) {
    const cleaned = text.replace(/[\u0000-\u001f\u007f]/g, '')
    if (!cleaned) return
    flushPendingText()
    for (let start = 0; start < cleaned.length; start += TEXT_MESSAGE_MAX) {
      if (!sendRawInput('text', { text: cleaned.slice(start, start + TEXT_MESSAGE_MAX) })) break
    }
  }

  useEffect(() => {
    manualRefLatest.current = manualRef
  }, [manualRef])

  useEffect(() => {
    let cancelled = false
    let socket: WebSocket | null = null
    let retryTimer: number | null = null
    let attempts = 0
    lastSeqRef.current = -1
    roleRef.current = 'viewer'
    controlModeRef.current = null
    wasControllerRef.current = false
    inputSeqRef.current = 0
    controllerRef.current = null
    composingRef.current = false
    clearPendingText()
    setController(null)
    setControlMode(null)
    setPendingAction(null)
    setNotice(null)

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
      socketRef.current = ws
      ws.onopen = () => {
        attempts = 0
        if (wasControllerRef.current) {
          setPendingAction('reconnect')
          ws.send(JSON.stringify({ type: 'control_reconnect' }))
        }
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
            if (mapped !== 'live' && mapped !== 'controlling') clearFrame()
            if (mapped === 'ended') clearLocalControl()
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
          setStatus(roleRef.current === 'controller' ? 'controlling' : 'live')
          setStreamError(null)
          return
        }
        if (message.type === 'control_granted') {
          const generation = message.generation
          const expires = message.control_expires_ms
          const waitExpires = message.wait_expires_ms
          if (
            typeof generation !== 'number' ||
            typeof expires !== 'number' ||
            typeof waitExpires !== 'number'
          ) {
            setStreamError('控制授权响应无效')
            setPendingAction(null)
            return
          }
          roleRef.current = 'controller'
          wasControllerRef.current = true
          const grantedMode = message.mode === 'manual' ? 'manual' : 'login'
          controlModeRef.current = grantedMode
          inputSeqRef.current = 0
          clearPendingText()
          const offset = clockOffsetRef.current
          const nextController = {
            generation,
            expiresMs: expires - offset,
            waitExpiresMs: waitExpires - offset,
          }
          controllerRef.current = nextController
          setController(nextController)
          setControlMode(grantedMode)
          setStatus('controlling')
          setPendingAction(null)
          setStreamError(null)
          setNotice(message.reconnected === true ? '已重连并换代，请继续输入' : null)
          window.setTimeout(() => surfaceRef.current?.focus(), 0)
          return
        }
        if (message.type === 'control_handed_off') {
          const handedMode = message.mode === 'manual' ? 'manual' : 'login'
          roleRef.current = 'viewer'
          controlModeRef.current = null
          wasControllerRef.current = false
          inputSeqRef.current = 0
          controllerRef.current = null
          clearPendingText()
          setController(null)
          setControlMode(null)
          setPendingAction(null)
          clearFrame()
          setStatus(handedMode === 'manual' ? 'live' : 'waiting_login')
          setStreamError(null)
          setNotice(
            handedMode === 'manual'
              ? '已交还并复核页面，正在继续执行'
              : '已交还并核验身份，正在继续执行',
          )
          return
        }
        if (message.type === 'control_released') {
          const releasedMode = message.mode === 'manual' ? 'manual' : 'login'
          roleRef.current = 'viewer'
          controlModeRef.current = null
          wasControllerRef.current = false
          inputSeqRef.current = 0
          controllerRef.current = null
          clearPendingText()
          setController(null)
          setControlMode(null)
          setPendingAction(null)
          clearFrame()
          setStatus(releasedMode === 'manual' ? 'live' : 'waiting_login')
          setNotice('已释放输入控制')
          return
        }
        if (message.type === 'input_ack') {
          setStreamError(null)
          const expires = message.control_expires_ms
          const current = controllerRef.current
          if (typeof expires === 'number' && current) {
            const localExpires = expires - clockOffsetRef.current
            if (localExpires > current.expiresMs) {
              const next = { ...current, expiresMs: localExpires }
              controllerRef.current = next
              setController(next)
            }
          }
          return
        }
        if (message.type === 'error') {
          const code = typeof message.code === 'string' ? message.code : 'STREAM_ERROR'
          const text =
            typeof message.message === 'string' && message.message
              ? message.message
              : '实时画面出现错误'
          setStreamError(text)
          setPendingAction(null)
          if (typeof message.input_seq === 'number') {
            inputSeqRef.current = message.input_seq
          }
          if (code === 'RECONNECT_EXPIRED' || code === 'RECONNECT_PENDING') {
            wasControllerRef.current = false
          }
          if (CONTROL_ERROR_CODES.has(code)) {
            const activeMode = controlModeRef.current
            roleRef.current = 'viewer'
            if (code !== 'RECONNECT_PENDING') wasControllerRef.current = false
            inputSeqRef.current = 0
            controllerRef.current = null
            controlModeRef.current = null
            clearPendingText()
            setController(null)
            setControlMode(null)
            if (code === 'LOGIN_REQUIRED') {
              setStatus('waiting_login')
            } else if (code !== 'LOGIN_POLICY_MISSING') {
              setStatus(
                activeMode === 'manual' || manualRefLatest.current ? 'live' : 'waiting_login',
              )
            }
          }
          return
        }
      }
      ws.onclose = (event) => {
        if (cancelled) return
        socket = null
        socketRef.current = null
        clearFrame()
        controllerRef.current = null
        controlModeRef.current = null
        clearPendingText()
        composingRef.current = false
        setController(null)
        setControlMode(null)
        setPendingAction(null)
        roleRef.current = 'viewer'
        if (event.code === 4401 || event.code === 4404) {
          wasControllerRef.current = false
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
      if (socketRef.current === socket) socketRef.current = null
      clearPendingText()
      revokeFrame()
    }
  }, [sessionId])

  useEffect(() => {
    if (!controlling && status !== 'waiting_login' && manualRef === null) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [controlling, status, manualRef])

  useEffect(() => {
    if (!controlling || controller === null || pendingAction !== null) return
    const mode = controlMode
    if (mode === null) return
    const controlRef = mode === 'manual' ? manualRef : loginRef
    if (mode === 'manual' && manualRef === null) {
      clearLocalControl()
      setStatus('live')
      setStreamError(null)
      setNotice('页面控制已结束')
      return
    }
    if (!controlRef) return
    const superseded = controlRef.generation > controller.generation
    const inactive =
      controlRef.state !== 'controlling' && controlRef.state !== 'verifying'
    if (!superseded && !(controlRef.generation >= controller.generation && inactive)) return
    const notice = superseded
      ? '控制已由新连接接管'
      : controlRef.reason === 'REVOKED'
        ? '输入控制已撤销'
        : mode === 'manual' && controlRef.state === 'cancelled'
          ? '页面控制已结束'
          : '已失去控制'
    clearLocalControl()
    setStatus(mode === 'manual' ? 'live' : 'waiting_login')
    setStreamError(null)
    setNotice(notice)
  }, [controlling, controller, controlMode, manualRef, loginRef, pendingAction])

  const activeViewport = frame?.viewport ?? viewport ?? { width: 1280, height: 720 }

  function handleSurfaceClick(event: MouseEvent<HTMLDivElement>) {
    if (roleRef.current !== 'controller') return
    surfaceRef.current?.focus()
    const point = toViewportPoint(
      event.clientX,
      event.clientY,
      event.currentTarget.getBoundingClientRect(),
      activeViewport,
    )
    if (!point) return
    sendInput('click', point)
  }

  function handleSurfaceKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (roleRef.current !== 'controller') return
    if (composingRef.current || event.nativeEvent.isComposing) return
    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
      if (event.key.toLowerCase() === 'v' && navigator.clipboard?.readText) {
        event.preventDefault()
        void navigator.clipboard
          .readText()
          .then((text) => {
            if (text && roleRef.current === 'controller') pasteText(text)
          })
          .catch(() => setStreamError('无法读取剪贴板，请直接输入或使用浏览器粘贴菜单'))
      }
      return
    }
    if (event.altKey) return
    if (SPECIAL_KEYS.has(event.key)) {
      event.preventDefault()
      sendInput('key', { key: event.key })
      return
    }
    if (event.key === ' ') {
      event.preventDefault()
      sendInput('key', { key: 'Space' })
      return
    }
    if (event.key.length === 1) {
      event.preventDefault()
      queueText(event.key)
    }
  }

  function handleCompositionStart() {
    composingRef.current = true
  }

  function handleCompositionEnd(event: CompositionEvent<HTMLDivElement>) {
    composingRef.current = false
    if (roleRef.current !== 'controller') return
    if (event.data) {
      queueText(event.data)
      flushPendingText()
    }
  }

  function handleSurfacePaste(event: ClipboardEvent<HTMLDivElement>) {
    if (roleRef.current !== 'controller') return
    event.preventDefault()
    pasteText(event.clipboardData.getData('text/plain'))
  }

  function sendControl(type: 'control_request' | 'control_reconnect' | 'control_handoff' | 'control_release') {
    const socket = socketRef.current
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setStreamError('实时连接尚未就绪，请稍后重试')
      return
    }
    flushPendingText()
    setStreamError(null)
    setNotice(null)
    setPendingAction(type)
    socket.send(JSON.stringify({ type }))
  }

  const showFrame = (status === 'live' || status === 'controlling' || controlling) && frame !== null

  useEffect(() => {
    if (!activeControlling || !showFrame) return
    const surface = surfaceRef.current
    if (!surface) return
    const wheelViewport: Viewport = {
      width: activeViewport.width,
      height: activeViewport.height,
    }
    const handleWheel = (event: globalThis.WheelEvent) => {
      event.preventDefault()
      if (!controlAllowsInput()) return
      const point = toViewportPoint(
        event.clientX,
        event.clientY,
        surface.getBoundingClientRect(),
        wheelViewport,
      )
      const delta = Math.max(-4000, Math.min(4000, Math.round(event.deltaY)))
      if (!point || delta === 0) return
      sendInput('scroll', { ...point, delta_y: delta })
    }
    surface.addEventListener('wheel', handleWheel, { passive: false })
    return () => surface.removeEventListener('wheel', handleWheel)
  }, [activeControlling, showFrame, activeViewport.width, activeViewport.height])

  const manualControlling = activeControlling && controlMode === 'manual'
  const manualMeta: { label: string; variant: BadgeVariant } = {
    label: '正在控制页面',
    variant: 'warning',
  }
  const expiredMeta: { label: string; variant: BadgeVariant } = {
    label: '控制已过期',
    variant: 'warning',
  }
  const meta = activeControlling
    ? manualControlling
      ? manualMeta
      : STATUS_META.controlling
    : controlling
      ? expiredMeta
      : STATUS_META[status]
  const waitingDeadline =
    controller?.waitExpiresMs ??
    (loginRef ? loginRef.wait_expires_ms - clockOffset : null)
  const controlDeadline =
    controller?.expiresMs ??
    (loginRef?.control_expires_ms != null
      ? loginRef.control_expires_ms - clockOffset
      : null)
  const waitingRemaining =
    status === 'waiting_login' && waitingDeadline !== null ? waitingDeadline - now : null
  const controlRemaining =
    controlling && controlDeadline !== null ? controlDeadline - now : null
  const totalRemaining =
    loginRef?.total_deadline_ms != null
      ? loginRef.total_deadline_ms - clockOffset - now
      : null
  const frozen = loginRef?.state === 'frozen'
  const canTakeOver = loginSupported && status === 'waiting_login' && !controlling
  const takeoverLabel = frozen ? '重连登录' : controller === null && loginRef?.state === 'waiting' ? '接管登录' : '重新接管登录'
  const manualFrozen = manualRef?.state === 'frozen'
  const manualRemaining =
    manualRef && typeof manualRef.wait_expires_ms === 'number'
      ? manualRef.wait_expires_ms - clockOffset - now
      : null
  const showManualControl =
    manualRef !== null &&
    !controlling &&
    status !== 'waiting_login' &&
    status !== 'ended' &&
    (manualRef.state === 'waiting' ||
      manualRef.state === 'frozen' ||
      manualRef.state === 'verifying')

  return (
    <Card data-session-id={sessionId} data-live-state={status}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          实时画面
          <Badge variant={meta.variant} data-testid="live-state-badge">
            {meta.label}
          </Badge>
          <Badge variant="outline">
            {activeControlling ? (manualControlling ? '页面控制' : '登录控制') : '只读观看'}
          </Badge>
        </CardTitle>
        <CardDescription>
          画面仅通过同源受鉴权的内存帧转发，不写入日志、证据或历史；人工输入只在当前控制连接临时使用，不保存按键原文，关闭本页不影响后台执行。
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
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
        {showFrame && frame && (
          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <span className="tabular-nums">帧 #{frame.seq}</span>
            <span className="tabular-nums">
              视口 {frame.viewport.width}×{frame.viewport.height}
            </span>
            {controlling && controller && (
              <>
                <span className="tabular-nums">控制代次 {controller.generation}</span>
                {controlRemaining !== null && (
                  <span className="tabular-nums">
                    本次控制剩余 {remainingText(controlRemaining)}
                  </span>
                )}
              </>
            )}
          </div>
        )}
        {showFrame && !activeControlling && (
          <img
            src={frame.url}
            alt="远程浏览器实时画面"
            className="w-full rounded-md border bg-muted"
          />
        )}
        {showFrame && activeControlling && (
          <div
            ref={surfaceRef}
            role="application"
            aria-label={manualControlling ? '页面控制画面' : '登录控制画面'}
            tabIndex={0}
            onClick={handleSurfaceClick}
            onKeyDown={handleSurfaceKeyDown}
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleCompositionEnd}
            onPaste={handleSurfacePaste}
            className={cn(
              'relative w-full cursor-crosshair rounded-md border bg-muted outline-none',
              'focus-visible:ring-2 focus-visible:ring-ring/50',
            )}
          >
            <img
              src={frame.url}
              alt={manualControlling ? '页面控制画面' : '登录控制画面'}
              draggable={false}
              className="w-full select-none rounded-md"
            />
            <p className="pointer-events-none absolute left-2 top-2 rounded bg-background/90 px-2 py-1 text-xs text-muted-foreground shadow-sm">
              点击画面聚焦后输入，支持按键、文字、粘贴与滚动
            </p>
          </div>
        )}
        {showManualControl && manualRef && (
          <Alert className="border-warning/30">
            <AlertTitle className="text-warning">
              {manualRef.state === 'frozen'
                ? '页面控制断线待重连'
                : manualRef.state === 'verifying'
                  ? '正在复核页面'
                  : '探索已暂停'}
            </AlertTitle>
            <AlertDescription>
              <div className="flex flex-col gap-2">
                <span>
                  {manualRef.state === 'frozen'
                    ? '原页面控制连接断线，输入已冻结；请在限时内由本人重连并换代。'
                    : manualRef.state === 'verifying'
                      ? '正在收回输入并复核访问入口、必要身份与页面，完成后恢复自动探索。'
                      : '自动探索已暂停。可在下方接管普通页面；交还后先收回输入并复核访问入口、必要身份和页面，再从新页面继续。'}
                </span>
                {manualRemaining !== null && (
                  <span className="tabular-nums">
                    人工等待剩余 {remainingText(Math.max(0, manualRemaining))}
                  </span>
                )}
                {manualRef.state !== 'verifying' && (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      disabled={pendingAction !== null}
                      onClick={() =>
                        sendControl(manualFrozen ? 'control_reconnect' : 'control_request')
                      }
                    >
                      {pendingAction && <Spinner data-icon="inline-start" />}
                      {pendingAction
                        ? '正在连接控制…'
                        : manualFrozen
                          ? '重连页面'
                          : '接管页面'}
                    </Button>
                  </div>
                )}
              </div>
            </AlertDescription>
          </Alert>
        )}
        {status === 'waiting_login' && !controlling && (
          <Alert className="border-warning/30">
            <AlertTitle className="text-warning">等待登录</AlertTitle>
            <AlertDescription>
              <div className="flex flex-col gap-2">
                <span>
                  {loginSupported
                    ? '当前为访问入口配置的登录页，自动化、模型调用、取证和普通直播已暂停；登录画面只会临时发送给本人当前控制连接。'
                    : '当前为登录或敏感页面，访问入口未配置授权登录策略，自动化保持阻止状态。'}
                </span>
                {(waitingRemaining !== null || totalRemaining !== null) && (
                  <span className="tabular-nums">
                    等待剩余 {waitingRemaining !== null ? remainingText(waitingRemaining) : '—'}
                    {totalRemaining !== null && ` · 总期限剩余 ${remainingText(totalRemaining)}`}
                  </span>
                )}
                {loginSupported && canTakeOver && (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      disabled={pendingAction !== null}
                      onClick={() =>
                        sendControl(frozen ? 'control_reconnect' : 'control_request')
                      }
                    >
                      {pendingAction && <Spinner data-icon="inline-start" />}
                      {pendingAction ? '正在连接控制…' : takeoverLabel}
                    </Button>
                  </div>
                )}
                {loginSupported && !canTakeOver && status === 'waiting_login' && (
                  <span className="text-xs text-muted-foreground">
                    正在等待可接管的登录状态…
                  </span>
                )}
              </div>
            </AlertDescription>
          </Alert>
        )}
        {controlling && controlExpired && controller && (
          <Alert className="border-warning/30">
            <AlertTitle className="text-warning">控制已过期</AlertTitle>
            <AlertDescription>
              <div className="flex flex-col gap-2">
                <span>
                  {controlMode === 'manual'
                    ? '页面控制有效期已过，输入已停止；请重新接管页面后再操作。'
                    : '登录控制有效期已过，输入已停止；请重新接管登录后再操作。'}
                </span>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={pendingAction !== null}
                    onClick={() => sendControl('control_request')}
                  >
                    {pendingAction && <Spinner data-icon="inline-start" />}
                    {controlMode === 'manual' ? '重新接管页面' : '重新接管登录'}
                  </Button>
                </div>
              </div>
            </AlertDescription>
          </Alert>
        )}
        {activeControlling && controller && (
          <Alert className="border-warning/30">
            <AlertTitle className="text-warning">
              {manualControlling ? '正在控制页面' : '正在控制登录'}
            </AlertTitle>
            <AlertDescription>
              <div className="flex flex-col gap-2">
                <span>
                  {manualControlling
                    ? '请在当前页面操作；完成后点击“交还并继续”，系统会先收回输入并复核访问入口、必要身份和页面，再恢复自动探索。'
                    : '请在当前画面扫码、填表或输入验证码；完成后点击“交还并继续”，系统撤销输入并核验访问入口、账号与空间后再恢复自动化。'}
                </span>
                {controlRemaining !== null && (
                  <span className="tabular-nums">
                    本次控制剩余 {remainingText(controlRemaining)}
                    {waitingRemaining !== null && ` · 等待总剩余 ${remainingText(waitingRemaining)}`}
                  </span>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={pendingAction !== null}
                    onClick={() => sendControl('control_handoff')}
                  >
                    {pendingAction === 'control_handoff' && <Spinner data-icon="inline-start" />}
                    交还并继续
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={pendingAction !== null}
                    onClick={() => sendControl('control_release')}
                  >
                    释放输入
                  </Button>
                </div>
              </div>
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
              实时连接已断开，输入已冻结；正在尝试由本人限时重连并换代。运行状态仍会继续刷新，可继续取消运行。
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
              浏览器会话已结束，不能恢复直播；历史截图请展开样例测试查看“步骤截图与媒体证据”。
            </p>
          </div>
        )}
        {notice && (
          <p role="status" className="text-xs text-muted-foreground">
            {notice}
          </p>
        )}
        {streamError && (
          <p role="status" className="text-xs text-warning">
            {streamError}
          </p>
        )}
        {viewport && status !== 'live' && status !== 'controlling' && status !== 'ended' && (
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
  const clockOffset = useMemo(
    () =>
      serverClockOffset(sessionQuery.data?.login ?? null) ??
      serverClockOffset(sessionQuery.data?.manual ?? null) ??
      0,
    [sessionQuery.data?.login, sessionQuery.data?.manual],
  )
  const endedDescription =
    target.kind === 'run'
      ? '浏览器会话已结束，不能恢复直播；历史截图请展开样例测试查看“步骤截图与媒体证据”。'
      : '探索会话已结束，不能恢复直播；历史截图请打开探索记录查看观察记录。'
  const waitingDescription =
    target.kind === 'run'
      ? '测试运行已开始，浏览器会话就绪后会自动显示实时画面。'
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

  return (
    <LiveBrowserStream
      key={sessionQuery.data.session_id}
      sessionId={sessionQuery.data.session_id}
      loginSupported={sessionQuery.data.login_supported}
      loginRef={sessionQuery.data.login ?? null}
      manualRef={sessionQuery.data.manual ?? null}
      clockOffset={clockOffset}
    />
  )
}
