import { ExternalLinkIcon, ImageIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { components } from '@/api/schema'
import { EmptyState } from '@/components/feedback'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'

type Evidence = components['schemas']['Evidence']
type Artifact = components['schemas']['Artifact']

class ArtifactLoadError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, status: number, message: string) {
    super(message)
    this.name = 'ArtifactLoadError'
    this.code = code
    this.status = status
  }
}

function artifactHref(artifactId: string): string {
  return `/api/v1/artifacts/${encodeURIComponent(artifactId)}`
}

async function loadArtifact(artifactId: string): Promise<Blob> {
  const response = await fetch(artifactHref(artifactId), {
    credentials: 'same-origin',
    cache: 'no-store',
  })
  if (response.ok) {
    return response.blob()
  }
  let code = response.status === 401 ? 'UNAUTHENTICATED' : 'HTTP_ERROR'
  let message = `读取附件失败 (${response.status})`
  try {
    const body = (await response.json()) as { code?: unknown; message?: unknown }
    if (typeof body.code === 'string' && body.code) code = body.code
    if (typeof body.message === 'string' && body.message) message = body.message
  } catch {
    // Non-JSON error response keeps the generic message.
  }
  throw new ArtifactLoadError(code, response.status, message)
}

type ArtifactErrorMeta = {
  label: string
  variant: 'warning' | 'destructive' | 'outline'
  message: string
}

function artifactErrorMeta(error: ArtifactLoadError): ArtifactErrorMeta {
  if (error.code === 'EVIDENCE_EXPIRED') {
    return {
      label: '已过期',
      variant: 'warning',
      message: '截图证据已过期并被部署侧清理，无法回读；已采集的独立事实仍保留。',
    }
  }
  if (error.code === 'EVIDENCE_CORRUPT') {
    return {
      label: '已损坏',
      variant: 'destructive',
      message: '截图内容与摘要不一致，证据不可复核，平台已拒绝返回字节。',
    }
  }
  if (error.code === 'NOT_FOUND') {
    return {
      label: '缺证',
      variant: 'warning',
      message: '未找到截图记录，可能尚未采集或部署侧已清理该附件。',
    }
  }
  if (error.code === 'UNAUTHENTICATED' || error.status === 401 || error.status === 403) {
    return {
      label: '无权访问',
      variant: 'destructive',
      message: '当前账号无权查看该截图，请确认登录身份。',
    }
  }
  return {
    label: '读取失败',
    variant: 'warning',
    message: `截图读取失败：${error.message}`,
  }
}

function ArtifactImage({ artifact }: { artifact: Artifact }) {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; url: string }
    | { status: 'error'; error: ArtifactLoadError }
  >({ status: 'loading' })

  useEffect(() => {
    let cancelled = false
    let objectUrl: string | null = null
    loadArtifact(artifact.id)
      .then((blob) => {
        if (cancelled) return
        objectUrl = URL.createObjectURL(blob)
        setState({ status: 'ready', url: objectUrl })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        const failure =
          error instanceof ArtifactLoadError
            ? error
            : new ArtifactLoadError('HTTP_ERROR', 0, String(error))
        setState({ status: 'error', error: failure })
      })
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [artifact.id])

  if (state.status === 'loading') {
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Spinner />
        <span>加载脱敏截图…</span>
      </div>
    )
  }
  if (state.status === 'error') {
    const meta = artifactErrorMeta(state.error)
    return (
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={meta.variant}>{meta.label}</Badge>
          <span className="text-xs text-muted-foreground">{state.error.code}</span>
        </div>
        <span className="text-xs whitespace-normal text-muted-foreground">{meta.message}</span>
      </div>
    )
  }
  const href = artifactHref(artifact.id)
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant="outline">脱敏截图</Badge>
        <span className="font-mono">{artifact.id}</span>
        <span>
          {artifact.media_type} · {artifact.bytes} B
        </span>
        <Button variant="link" size="xs" asChild>
          <a href={href} target="_blank" rel="noreferrer">
            查看原图
            <ExternalLinkIcon data-icon="inline-end" />
          </a>
        </Button>
        <Button variant="link" size="xs" asChild>
          <a href={href} download={artifact.id}>
            下载
          </a>
        </Button>
      </div>
      <a href={href} target="_blank" rel="noreferrer" className="w-fit">
        <img
          src={state.url}
          alt={`步骤 ${artifact.step_id} 的脱敏截图`}
          className="max-h-72 w-auto max-w-full rounded-md border"
        />
      </a>
    </div>
  )
}

export function EvidenceMedia({
  evidence,
  artifacts,
}: {
  evidence: Evidence
  artifacts: Artifact[]
}) {
  if (evidence.missing_reason) {
    return (
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="warning">缺证</Badge>
          <span className="text-xs text-muted-foreground">截图未保存</span>
        </div>
        <span className="text-xs whitespace-normal text-muted-foreground">
          {evidence.missing_reason}
        </span>
      </div>
    )
  }
  if (evidence.attachment_ref) {
    // Only match server-returned artifacts; never turn an arbitrary reference into a URL.
    const artifact = artifacts.find((item) => item.id === evidence.attachment_ref)
    if (!artifact) {
      return (
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">历史本地引用</Badge>
            <span className="font-mono text-xs text-muted-foreground">
              {evidence.attachment_ref}
            </span>
          </div>
          <span className="text-xs whitespace-normal text-muted-foreground">
            这是历史上保存在执行机器本地的附件引用，未上传到平台，无法在线查看，也不会拼成链接。
          </span>
        </div>
      )
    }
    return <ArtifactImage key={artifact.id} artifact={artifact} />
  }
  return <span className="text-xs text-muted-foreground">无截图证据</span>
}

export function EvidenceMediaList({
  evidence,
  artifacts,
}: {
  evidence: Evidence[]
  artifacts: Artifact[]
}) {
  const items = evidence.filter(
    (entry) => entry.source === 'browser' || entry.attachment_ref || entry.missing_reason,
  )
  if (items.length === 0) {
    return <EmptyState title="没有截图或媒体证据" compact icon={<ImageIcon />} />
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-3">
        {items.map((entry) => (
          <div
            key={`${entry.source}:${entry.step}:${entry.object}`}
            className="flex flex-col gap-2 rounded-md border p-3"
          >
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Badge variant="secondary">步骤 {entry.step}</Badge>
              <span className="font-mono">{entry.object}</span>
              <span className="text-muted-foreground">{entry.source}</span>
              {typeof entry.facts?.media_note === 'string' && (
                <span className="text-muted-foreground">{entry.facts.media_note}</span>
              )}
            </div>
            <EvidenceMedia evidence={entry} artifacts={artifacts} />
          </div>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        截图保存在部署侧对象存储，默认保留 30 天（以部署配置的保留期限为准），由部署侧按期限清理对象存储；过期清理后只保留记录与已采集的独立事实，无法回读截图。
      </p>
    </div>
  )
}
