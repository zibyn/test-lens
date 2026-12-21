import { useQuery } from '@tanstack/react-query'
import { DownloadIcon } from 'lucide-react'
import { useMemo, useState, type FormEvent } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { RunLink } from '@/components/run-link'
import { StatusBadge } from '@/components/status-badge'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { downloadJson } from '@/lib/download'
import { formatMs } from '@/lib/format'
import { activePollInterval, isActive, runStateMeta, selectionLabel } from '@/lib/run-status'

type Run = components['schemas']['Run']
type CompareResult = components['schemas']['CompareResult']

interface FailedRow {
  case_id: string
  row_id: string
}

function parseHttpUrl(value: string): URL | null {
  try {
    const parsed = new URL(value.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.host) return null
    return parsed
  } catch {
    return null
  }
}

export function RetestRequest({
  run,
  result,
}: {
  run: Run
  result: CompareResult
}) {
  const failedRows = useMemo<FailedRow[]>(() => {
    const map = new Map<string, FailedRow>()
    for (const entry of result.comparison.rule_evidence) {
      if (entry.side === 'candidate' && entry.status === 'FAIL') {
        map.set(`${entry.case_id}/${entry.row_id}`, {
          case_id: entry.case_id,
          row_id: entry.row_id,
        })
      }
    }
    if (map.size === 0) {
      for (const change of result.comparison.changes) {
        if (change.after_counts.failed > 0) {
          map.set(`${change.case_id}/${change.row_id}`, {
            case_id: change.case_id,
            row_id: change.row_id,
          })
        }
      }
    }
    return Array.from(map.values())
  }, [result])

  const buildsQuery = useQuery({
    queryKey: ['systems', run.system.id, 'builds'],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/systems/{system_id}/builds', {
          params: { path: { system_id: run.system.id }, query: { limit: 100 } },
        }),
      ),
  })
  const builds = buildsQuery.data?.items ?? []
  const [buildId, setBuildId] = useState(run.build.id)
  const effectiveBuildId = builds.some((item) => item.id === buildId)
    ? buildId
    : builds.some((item) => item.id === run.build.id)
      ? run.build.id
      : (builds[0]?.id ?? '')
  const selectedBuild = builds.find((item) => item.id === effectiveBuildId)

  const [selectedRowKey, setSelectedRowKey] = useState('')
  const effectiveRowKey = failedRows.some(
    (row) => `${row.case_id}/${row.row_id}` === selectedRowKey,
  )
    ? selectedRowKey
    : failedRows.length > 0
      ? `${failedRows[0].case_id}/${failedRows[0].row_id}`
      : ''
  const selectedRow = failedRows.find(
    (row) => `${row.case_id}/${row.row_id}` === effectiveRowKey,
  )

  const [targetUrl, setTargetUrl] = useState('')
  const [script, setScript] = useState('')
  const [grants, setGrants] = useState('')
  const [targetError, setTargetError] = useState<string | null>(null)
  const [scriptError, setScriptError] = useState<string | null>(null)
  const [exported, setExported] = useState<{ file: string; command: string } | null>(null)

  const suiteRuns = useQuery({
    queryKey: ['runs', 'retest-results', run.suite.id],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/runs', {
          params: { query: { suite_id: run.suite.id, limit: 5 } },
        }),
      ),
    refetchInterval: (query) =>
      query.state.data?.items.some((item) => isActive(item.state))
        ? activePollInterval()
        : false,
    refetchIntervalInBackground: true,
  })

  const apiUrl = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:8010'

  function handleExport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const parsed = parseHttpUrl(targetUrl)
    const nextTargetError =
      !targetUrl.trim()
        ? '请填写授权目标网址'
        : parsed === null
          ? '目标网址必须是有效的 http 或 https 地址'
          : null
    const nextScriptError = script.trim().length === 0 ? '请填写项目内受信任脚本路径' : null
    setTargetError(nextTargetError)
    setScriptError(nextScriptError)
    if (nextTargetError) {
      document.getElementById('retest-target-url')?.focus()
      return
    }
    if (nextScriptError) {
      document.getElementById('retest-script')?.focus()
      return
    }
    if (parsed === null || !selectedRow || !selectedBuild) return
    const origin = parsed.origin
    const authorizedGrants = grants
      .split(/[,\s，]+/)
      .map((item) => item.trim())
      .filter(Boolean)
    const request = {
      version: 1,
      kind: 'regression',
      approved_task: {
        system_id: run.system.id,
        build: selectedBuild.build,
        suite_id: run.suite.id,
        suite_version: run.suite.version,
        case_id: selectedRow.case_id,
        row_id: selectedRow.row_id,
        repeats: run.repeats,
      },
      target: {
        url: parsed.href,
        authorized_origins: [origin],
        audit_origin: origin,
        reset_url: `${origin}/__admin/reset`,
        cleanup_url: `${origin}/__admin/cleanup`,
      },
      policy: {
        budget: { max_steps: 30, max_duration_ms: 120_000 },
        authorized_grants: authorizedGrants,
      },
      script: script.trim(),
    }
    const fileName = `retest-${run.id}-${selectedRow.case_id}-${selectedRow.row_id}.json`
    downloadJson(fileName, request)
    setExported({
      file: fileName,
      command: `node runner/bin/regression.js --request ${fileName} --api-url ${apiUrl}`,
    })
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>导出复测请求</CardTitle>
        <CardDescription>
          保留任务版本 {run.suite.id} v{run.suite.version}、指定目标构建与失败行范围，交给受信任项目执行器复测并导回结果。
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <Alert>
          <AlertTitle>局部复测通过后仍需全量回归</AlertTitle>
          <AlertDescription>
            复测只验证所选失败行；即使局部通过，也不能代替覆盖全部用例行的全量回归与发布判断。
          </AlertDescription>
        </Alert>

        {failedRows.length === 0 ? (
          <EmptyState
            title="本次对比没有候选失败行"
            description="没有可复测的失败行；如需复测其他范围，请回到运行页创建新运行。"
          />
        ) : (
          <form onSubmit={handleExport} className="flex flex-col gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="retest-row">复测失败行</FieldLabel>
                <NativeSelect
                  id="retest-row"
                  className="w-full"
                  value={effectiveRowKey}
                  onChange={(event) => setSelectedRowKey(event.target.value)}
                >
                  {failedRows.map((row) => {
                    const key = `${row.case_id}/${row.row_id}`
                    return (
                      <NativeSelectOption key={key} value={key}>
                        {key}
                      </NativeSelectOption>
                    )
                  })}
                </NativeSelect>
                <FieldDescription>
                  任务版本与重复次数沿用候选运行（{run.repeats} 次）。
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="retest-build">目标构建</FieldLabel>
                <NativeSelect
                  id="retest-build"
                  className="w-full"
                  value={effectiveBuildId}
                  disabled={builds.length === 0}
                  onChange={(event) => setBuildId(event.target.value)}
                >
                  {builds.length === 0 && (
                    <NativeSelectOption value="" disabled>
                      {buildsQuery.isPending ? '加载中…' : '暂无构建版本'}
                    </NativeSelectOption>
                  )}
                  {builds.map((item) => (
                    <NativeSelectOption key={item.id} value={item.id}>
                      {item.build}
                      {item.id === run.build.id ? '（本次候选）' : ''}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <FieldError>{buildsQuery.isError ? formatApiError(buildsQuery.error) : null}</FieldError>
              </Field>
              <Field data-invalid={targetError ? true : undefined}>
                <FieldLabel htmlFor="retest-target-url">授权目标网址</FieldLabel>
                <Input
                  id="retest-target-url"
                  type="url"
                  value={targetUrl}
                  placeholder="例如：http://127.0.0.1:4310/orders"
                  aria-invalid={targetError ? true : undefined}
                  onChange={(event) => {
                    setTargetUrl(event.target.value)
                    setTargetError(null)
                  }}
                />
                <FieldDescription>
                  授权来源、审计来源与重置/清理入口都限定为该网址来源。
                </FieldDescription>
                <FieldError>{targetError}</FieldError>
              </Field>
              <Field data-invalid={scriptError ? true : undefined}>
                <FieldLabel htmlFor="retest-script">项目脚本</FieldLabel>
                <Input
                  id="retest-script"
                  value={script}
                  placeholder="例如：examples/refund-regression.js"
                  aria-invalid={scriptError ? true : undefined}
                  onChange={(event) => {
                    setScript(event.target.value)
                    setScriptError(null)
                  }}
                />
                <FieldDescription>必须位于项目目录内，由受信任执行器加载。</FieldDescription>
                <FieldError>{scriptError}</FieldError>
              </Field>
              <Field className="sm:col-span-2">
                <FieldLabel htmlFor="retest-grants">授权动作（可选，逗号分隔）</FieldLabel>
                <Input
                  id="retest-grants"
                  value={grants}
                  placeholder="例如：fill_refund, submit_refund, approve_refund"
                  onChange={(event) => setGrants(event.target.value)}
                />
                <FieldDescription>仅授权复测脚本需要的动作；不填写则不授予额外动作。</FieldDescription>
              </Field>
            </div>
            <div>
              <Button type="submit">
                <DownloadIcon />
                导出复测请求
              </Button>
            </div>
          </form>
        )}

        {exported && (
          <div className="flex flex-col gap-2 rounded-lg border p-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Badge variant="success">已导出</Badge>
              <span className="font-mono text-xs">{exported.file}</span>
              <CopyButton value={exported.file} label="复制文件名" />
            </div>
            <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">
              {exported.command}
            </pre>
            <p className="text-xs text-muted-foreground">
              执行器完成后会把结果导入为新的运行；可在下方刷新查看返回结果。
            </p>
          </div>
        )}

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-medium">查看返回结果</h3>
              <p className="text-xs text-muted-foreground">
                同测试集的最近运行；复测导入后出现的新运行可直接打开查看判定与证据。
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void suiteRuns.refetch()}
            >
              刷新返回结果
            </Button>
          </div>
          {suiteRuns.isPending && <LoadingState />}
          {suiteRuns.isError && (
            <ErrorAlert>加载运行失败：{formatApiError(suiteRuns.error)}</ErrorAlert>
          )}
          {suiteRuns.data && suiteRuns.data.items.length === 0 && (
            <EmptyState title="还没有同测试集的运行" compact />
          )}
          {suiteRuns.data && suiteRuns.data.items.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>运行</TableHead>
                  <TableHead>构建</TableHead>
                  <TableHead>范围</TableHead>
                  <TableHead>状态</TableHead>
                  <TableHead>创建时间</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {suiteRuns.data.items.map((item) => (
                  <TableRow key={item.id}>
                    <TableCell>
                      <RunLink runId={item.id} short />
                      {item.id === run.id && (
                        <Badge variant="outline" className="ml-2">
                          本次候选
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="font-mono text-xs">{item.build.build}</TableCell>
                    <TableCell className="text-xs">{selectionLabel(item.selection)}</TableCell>
                    <TableCell>
                      <StatusBadge meta={runStateMeta} code={item.state} />
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                      {formatMs(item.created_ms)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </div>
      </CardContent>
    </Card>
  )
}
