import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useRef, useState, type FormEvent } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatMs } from '@/lib/format'
import {
  activePollInterval,
  isActive,
  modeLabels,
  runStateMeta,
  scopeLabels,
  type RunMode,
  type RunScope,
} from '@/lib/run-status'

type StartRun = components['schemas']['StartRun']
type Selection = components['schemas']['Selection']
type Observation = components['schemas']['Observation']

export const Route = createFileRoute('/runs/')({ component: RunsPage })

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `key-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function parseJsonArrayField<T>(
  label: string,
  raw: string,
): { items: T[] | null; error: string | null } {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { items: null, error: null }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { items: null, error: `${label} 不是合法 JSON：${detail}` }
  }
  if (!Array.isArray(parsed)) {
    return { items: null, error: `${label} 必须是 JSON 数组` }
  }
  return { items: parsed as T[], error: null }
}

function RunsPage() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()

  const [targetId, setTargetId] = useState('')
  const [targetRev, setTargetRev] = useState('1')
  const [suiteId, setSuiteId] = useState('')
  const [suiteRev, setSuiteRev] = useState('1')
  const [repeats, setRepeats] = useState('1')
  const [mode, setMode] = useState<RunMode>('live')
  const [scope, setScope] = useState<RunScope>('all')
  const [selectionJson, setSelectionJson] = useState('')
  const [basisId, setBasisId] = useState('')
  const [parentId, setParentId] = useState('')
  const [observationsJson, setObservationsJson] = useState('')
  const [formError, setFormError] = useState<string | null>(null)
  const pendingKeyRef = useRef<{ body: string; key: string } | null>(null)

  const runs = useQuery({
    queryKey: ['runs'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/runs', { params: { query: { limit: 100 } } })),
    refetchInterval: (query) =>
      query.state.data?.items.some((run) => isActive(run.state)) ? activePollInterval() : false,
    refetchIntervalInBackground: true,
  })

  const createRun = useMutation({
    mutationFn: async ({ body, key }: { body: StartRun; key: string }) =>
      unwrap(
        await api.POST('/api/v1/runs', {
          params: { header: { 'Idempotency-Key': key } },
          body,
        }),
      ),
    onSuccess: (run) => {
      pendingKeyRef.current = null
      void queryClient.invalidateQueries({ queryKey: ['runs'] })
      void navigate({ to: '/runs/$runId', params: { runId: run.id } })
    },
  })

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFormError(null)

    const trimmedTargetId = targetId.trim()
    const trimmedSuiteId = suiteId.trim()
    const targetRevNumber = Number(targetRev)
    const suiteRevNumber = Number(suiteRev)
    const repeatsNumber = Number(repeats)

    if (!trimmedTargetId) {
      setFormError('请填写目标 ID')
      return
    }
    if (!Number.isInteger(targetRevNumber) || targetRevNumber < 1) {
      setFormError('目标修订号必须是正整数')
      return
    }
    if (!trimmedSuiteId) {
      setFormError('请填写测试集 ID')
      return
    }
    if (!Number.isInteger(suiteRevNumber) || suiteRevNumber < 1) {
      setFormError('测试集修订号必须是正整数')
      return
    }
    if (!Number.isInteger(repeatsNumber) || repeatsNumber < 1 || repeatsNumber > 10) {
      setFormError('重复次数必须是 1 到 10 之间的整数')
      return
    }

    const selection = parseJsonArrayField<Selection>('selection', selectionJson)
    if (selection.error) {
      setFormError(selection.error)
      return
    }
    const observations = parseJsonArrayField<Observation>('observations', observationsJson)
    if (observations.error) {
      setFormError(observations.error)
      return
    }

    const body: StartRun = {
      target: { id: trimmedTargetId, rev: targetRevNumber },
      suite: { id: trimmedSuiteId, rev: suiteRevNumber },
      repeats: repeatsNumber,
      mode,
      scope,
    }
    if (selection.items) {
      body.selection = selection.items
    }
    if (basisId.trim()) {
      body.basis_id = basisId.trim()
    }
    if (parentId.trim()) {
      body.parent_id = parentId.trim()
    }
    if (observations.items) {
      body.observations = observations.items
    }

    const bodyJson = JSON.stringify(body)
    if (!pendingKeyRef.current || pendingKeyRef.current.body !== bodyJson) {
      pendingKeyRef.current = { body: bodyJson, key: newIdempotencyKey() }
    }

    createRun.mutate({ body, key: pendingKeyRef.current.key })
  }

  const errorText = formError ?? (createRun.isError ? formatApiError(createRun.error) : null)

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">运行</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          创建评测运行，查看执行进度、试验明细与结构化汇总。
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>新建评测运行</CardTitle>
          <CardDescription>
            提交时携带新的 Idempotency-Key；同一请求失败重试且表单未变化时复用原键。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-5">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor="run-target-id">目标 ID</Label>
                <Input
                  id="run-target-id"
                  value={targetId}
                  onChange={(event) => setTargetId(event.target.value)}
                  placeholder="例如：checkout"
                  autoComplete="off"
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="run-target-rev">目标修订号</Label>
                <Input
                  id="run-target-rev"
                  type="number"
                  min={1}
                  step={1}
                  value={targetRev}
                  onChange={(event) => setTargetRev(event.target.value)}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="run-suite-id">测试集 ID</Label>
                <Input
                  id="run-suite-id"
                  value={suiteId}
                  onChange={(event) => setSuiteId(event.target.value)}
                  placeholder="例如：approval"
                  autoComplete="off"
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="run-suite-rev">测试集修订号</Label>
                <Input
                  id="run-suite-rev"
                  type="number"
                  min={1}
                  step={1}
                  value={suiteRev}
                  onChange={(event) => setSuiteRev(event.target.value)}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="run-repeats">重复次数（1-10）</Label>
                <Input
                  id="run-repeats"
                  type="number"
                  min={1}
                  max={10}
                  step={1}
                  value={repeats}
                  onChange={(event) => setRepeats(event.target.value)}
                />
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="grid gap-1.5">
                  <Label htmlFor="run-mode">模式</Label>
                  <Select
                    id="run-mode"
                    value={mode}
                    onChange={(event) => setMode(event.target.value as RunMode)}
                  >
                    <option value="live">实时 (live)</option>
                    <option value="import">导入 (import)</option>
                  </Select>
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="run-scope">范围</Label>
                  <Select
                    id="run-scope"
                    value={scope}
                    onChange={(event) => setScope(event.target.value as RunScope)}
                  >
                    <option value="all">全部 (all)</option>
                    <option value="selected">选定行 (selected)</option>
                    <option value="failed">失败复跑 (failed)</option>
                  </Select>
                </div>
              </div>
            </div>

            <div className="space-y-4 border-t pt-4">
              <p className="text-xs text-muted-foreground">
                以下字段均可留空；范围、模式相关的必填约束由后端校验。
              </p>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="grid gap-1.5">
                  <Label htmlFor="run-basis-id">基准运行 ID（basis_id，可选）</Label>
                  <Input
                    id="run-basis-id"
                    value={basisId}
                    onChange={(event) => setBasisId(event.target.value)}
                    placeholder="用于对比的已完成运行"
                    autoComplete="off"
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="run-parent-id">父运行 ID（parent_id，可选）</Label>
                  <Input
                    id="run-parent-id"
                    value={parentId}
                    onChange={(event) => setParentId(event.target.value)}
                    placeholder="scope=failed 时必填"
                    autoComplete="off"
                  />
                </div>
              </div>
              <div className="grid gap-4 lg:grid-cols-2">
                <div className="grid gap-1.5">
                  <Label htmlFor="run-selection">
                    selection JSON 数组（scope=selected 时必填）
                  </Label>
                  <Textarea
                    id="run-selection"
                    value={selectionJson}
                    onChange={(event) => setSelectionJson(event.target.value)}
                    spellCheck={false}
                    placeholder={'[{"case_id": "approval", "row_id": "low"}]'}
                    className="min-h-28 resize-y font-mono text-xs leading-relaxed"
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="run-observations">
                    observations JSON 数组（mode=import 时必填）
                  </Label>
                  <Textarea
                    id="run-observations"
                    value={observationsJson}
                    onChange={(event) => setObservationsJson(event.target.value)}
                    spellCheck={false}
                    placeholder={
                      '[{"case_id": "approval", "row_id": "low", "rep": 1, "source_id": "s1", "facts": {}}]'
                    }
                    className="min-h-28 resize-y font-mono text-xs leading-relaxed"
                  />
                </div>
              </div>
            </div>

            <Button type="submit" disabled={createRun.isPending}>
              {createRun.isPending ? '提交中…' : '开始运行'}
            </Button>
          </form>
          {errorText && <p className="mt-3 text-sm text-destructive">{errorText}</p>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>运行列表</CardTitle>
          <CardDescription>进行中的运行会自动刷新状态。</CardDescription>
        </CardHeader>
        <CardContent>
          {runs.isPending && <p className="text-sm text-muted-foreground">加载中…</p>}
          {runs.isError && (
            <p className="text-sm text-destructive">加载失败：{formatApiError(runs.error)}</p>
          )}
          {runs.data && runs.data.items.length === 0 && (
            <p className="text-sm text-muted-foreground">还没有评测运行，先创建一个。</p>
          )}
          {runs.data && runs.data.items.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>运行 ID</TableHead>
                  <TableHead>目标</TableHead>
                  <TableHead>测试集</TableHead>
                  <TableHead>模式</TableHead>
                  <TableHead>范围</TableHead>
                  <TableHead>状态</TableHead>
                  <TableHead>已结算 / 计划</TableHead>
                  <TableHead>创建时间</TableHead>
                  <TableHead>基准</TableHead>
                  <TableHead>父运行</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {runs.data.items.map((run) => {
                  const meta = runStateMeta[run.state]
                  return (
                    <TableRow key={run.id}>
                      <TableCell>
                        <Link
                          to="/runs/$runId"
                          params={{ runId: run.id }}
                          className="font-mono text-xs font-medium underline-offset-4 hover:underline"
                        >
                          {run.id}
                        </Link>
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {run.target.id}@{run.target.rev}
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {run.suite.id}@{run.suite.rev}
                      </TableCell>
                      <TableCell title={run.mode}>{modeLabels[run.mode]}</TableCell>
                      <TableCell title={run.scope}>{scopeLabels[run.scope]}</TableCell>
                      <TableCell>
                        <Badge variant={meta.variant} className={meta.className} title={run.state}>
                          {meta.label}
                        </Badge>
                      </TableCell>
                      <TableCell className="tabular-nums">
                        {run.settled} / {run.expected}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {formatMs(run.created_ms)}
                      </TableCell>
                      <TableCell>
                        {run.basis_id ? (
                          <Link
                            to="/runs/$runId"
                            params={{ runId: run.basis_id }}
                            className="font-mono text-xs underline-offset-4 hover:underline"
                          >
                            {run.basis_id}
                          </Link>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell>
                        {run.parent_id ? (
                          <Link
                            to="/runs/$runId"
                            params={{ runId: run.parent_id }}
                            className="font-mono text-xs underline-offset-4 hover:underline"
                          >
                            {run.parent_id}
                          </Link>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
