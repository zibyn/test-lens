import { useQuery } from '@tanstack/react-query'
import { useMemo, useState, type FormEvent } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { useRegressionExport } from '@/components/regression-request'
import { RunLink } from '@/components/run-link'
import { RunConclusion } from '@/components/run-table'
import { StatusBadge } from '@/components/status-badge'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatMs } from '@/lib/format'
import { isExternal } from '@/lib/regression'
import {
  activePollInterval,
  isActive,
  resolveOptionSelection,
  runStateMeta,
  selectionLabel,
  summarizeRunScope,
  summarizeRunTarget,
} from '@/lib/run-status'
import { useSuiteVersion } from '@/lib/use-suite-version'

type Run = components['schemas']['Run']
type CompareResult = components['schemas']['CompareResult']

type FailedRow = components['schemas']['SelectionPair']

export function RetestRequest({
  run,
  result,
}: {
  run: Run
  result: CompareResult
}) {
  const version = useSuiteVersion(run.suite.id, run.suite.version)
  const failedRows = useMemo(() => {
    const externalIds = new Set(version.data?.spec.cases.filter(isExternal).map((item) => item.id))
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
    return Array.from(map.values()).filter((row) => externalIds.has(row.case_id))
  }, [result, version.data])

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
  const buildResolution = resolveOptionSelection({
    selectedId: buildId,
    items: builds,
    total: buildsQuery.data?.total,
    pending: buildsQuery.isPending,
  })
  const effectiveBuildId = buildResolution.value
  const effectiveBuild = buildResolution.item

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
  const scope = summarizeRunScope({
    rows: failedRows.map((row) => ({ caseId: row.case_id, rowId: row.row_id })),
    selectionKind: 'selected',
    selectionKeys: selectedRow ? [`${selectedRow.case_id}/${selectedRow.row_id}`] : [],
    repeats: run.repeats,
  })
  const targetSummary = summarizeRunTarget({ mode: 'retest', environment: null })

  const regression = useRegressionExport('导出复测请求')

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

  function handleExport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedRow || !effectiveBuildId) return
    regression.exportRequest(
      event.currentTarget,
      {
        system_id: run.system.id,
        build_id: effectiveBuildId,
        suite: run.suite,
        repeats: run.repeats,
        selection: { kind: 'selected', pairs: [selectedRow] },
      },
      `retest-${run.id}-${selectedRow.case_id}-${selectedRow.row_id}.json`,
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>导出复测请求</CardTitle>
        <CardDescription>
          保留测试集版本 {run.suite.id} v{run.suite.version}、目标被测版本与失败样例范围，交给受信任项目执行器复测并导回结果。
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <Alert>
          <AlertTitle>局部复测通过后仍需全量复测</AlertTitle>
          <AlertDescription>
            复测只验证所选失败样例；即使局部通过，也不能代替覆盖全部样例的全量测试与发布检查。
          </AlertDescription>
        </Alert>

        {version.isPending ? (
          <LoadingState label="加载测试集版本…" />
        ) : version.isError ? (
          <ErrorAlert>{formatApiError(version.error)}</ErrorAlert>
        ) : failedRows.length === 0 ? (
          <EmptyState
            title="本次对比没有可复测的外部事实失败样例"
            description="步骤用例可在运行页选择“复测失败样例”。"
          />
        ) : (
          <form onSubmit={handleExport} onChange={regression.clear} className="flex flex-col gap-4">
            <FieldGroup className="grid gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="retest-row">复测失败样例</FieldLabel>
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
                  测试集版本与重复次数沿用候选运行（{run.repeats} 次）。
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="retest-build">目标被测版本</FieldLabel>
                <NativeSelect
                  id="retest-build"
                  className="w-full"
                  value={effectiveBuildId}
                  disabled={builds.length === 0}
                  onChange={(event) => setBuildId(event.target.value)}
                >
                  {effectiveBuildId === '' && (
                    <NativeSelectOption value="" disabled>
                      {buildResolution.status === 'invalid'
                        ? `已失效：${buildId}，请重新选择`
                        : buildsQuery.isPending
                          ? '加载中…'
                          : '暂无被测版本'}
                    </NativeSelectOption>
                  )}
                  {buildResolution.status === 'incomplete' && (
                    <NativeSelectOption value={buildId}>
                      {buildId}（未在已加载选项中）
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
            </FieldGroup>
            <section aria-label="提交前核对" className="rounded-lg border p-4 text-sm">
              <h3 className="font-medium">提交前核对</h3>
              <dl className="mt-3 grid gap-2 sm:grid-cols-2">
                <div>
                  <dt className="text-muted-foreground">被测对象</dt>
                  <dd>
                    {run.system.name}（{run.system.id}）
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">被测版本</dt>
                  <dd>
                    {effectiveBuild
                      ? `${effectiveBuild.build}（${effectiveBuild.id}）`
                      : effectiveBuildId || '未选择'}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">测试集版本</dt>
                  <dd>
                    {run.suite.name} v{run.suite.version}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">执行方式</dt>
                  <dd>{targetSummary.modeLabel}</dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-muted-foreground">目标摘要</dt>
                  <dd>外部事实用例由项目脚本执行；不创建平台运行。</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">范围</dt>
                  <dd>指定样例（局部范围）</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">重复次数</dt>
                  <dd>{run.repeats} 次</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">样例数</dt>
                  <dd>{scope.rowCount} 个样例</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">计划次数</dt>
                  <dd>{scope.plannedCount} 次</dd>
                </div>
              </dl>
            </section>
            {effectiveBuildId ? regression.fields : (
              <ErrorAlert>请选择有效的被测版本后导出复测请求。</ErrorAlert>
            )}
          </form>
        )}

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-medium">查看返回结果</h3>
              <p className="text-xs text-muted-foreground">
                同测试集的最近运行；复测导入后出现的新运行可直接打开查看样例测试结果与证据。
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
                  <TableHead>被测版本</TableHead>
                  <TableHead>范围</TableHead>
                  <TableHead>状态</TableHead>
                  <TableHead>单次结论</TableHead>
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
                    <TableCell><RunConclusion run={item} /></TableCell>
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
