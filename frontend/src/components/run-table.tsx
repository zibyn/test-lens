import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { CopyButton } from '@/components/copy-button'
import { RunLink } from '@/components/run-link'
import { StatusBadge } from '@/components/status-badge'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button, buttonVariants } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { runOutcomeNextStep } from '@/components/run-outcome'
import { formatMs } from '@/lib/format'
import {
  decisionMeta,
  executionModeLabel,
  isActive,
  runStateMeta,
  selectionLabel,
  sourceLabel,
} from '@/lib/run-status'

type RunListItem = components['schemas']['RunListItem']

function CancelRunAction({ run }: { run: RunListItem }) {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const cancelRun = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST('/api/v1/runs/{run_id}/cancel', {
          params: { path: { run_id: run.id } },
        }),
      ),
    onSuccess: (updated) => {
      queryClient.setQueryData(['runs', run.id], updated)
      void queryClient.invalidateQueries({ queryKey: ['runs'] })
    },
    onSettled: () => {
      setOpen(false)
    },
  })
  const cancelling = cancelRun.isPending || run.state === 'CANCELLING'
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="xs"
        className="mt-1"
        disabled={cancelling}
        onClick={() => setOpen(true)}
      >
        {cancelling && <Spinner data-icon="inline-start" />}
        {cancelling ? '取消中…' : '取消运行'}
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>取消这次运行？</AlertDialogTitle>
            <AlertDialogDescription>
              运行 <span className="font-mono">{run.id}</span>{' '}
              将中止正在执行的浏览器会话，取消后不再启动新动作；已观察到的事实会保留。此操作不可撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {cancelRun.isError && (
            <Alert variant="destructive">
              <AlertDescription>取消失败：{formatApiError(cancelRun.error)}</AlertDescription>
            </Alert>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={cancelRun.isPending}>继续运行</AlertDialogCancel>
            <AlertDialogAction
              className={buttonVariants({ variant: 'destructive' })}
              disabled={cancelRun.isPending}
              onClick={(event) => {
                event.preventDefault()
                cancelRun.mutate()
              }}
            >
              {cancelRun.isPending ? '正在取消…' : '确认取消'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export function RunConclusion({ run }: { run: RunListItem }) {
  const { outcome, expected } = run
  if (!outcome) {
    return <span className="text-xs text-muted-foreground">{isActive(run.state) ? '待判定' : '暂无结论'}</span>
  }

  const partialPass = outcome.decision === 'CLEAR' && run.selection.kind !== 'all'
  const unknownChecks =
    typeof outcome.unknown_checks === 'number' ? outcome.unknown_checks : null
  return (
    <div className="flex max-w-48 flex-col items-start gap-1 whitespace-normal">
      <div className="flex items-center gap-2 text-xs tabular-nums">
        <StatusBadge meta={decisionMeta} code={outcome.decision} />
        {outcome.failed > 0
          ? `${outcome.failed}/${expected} 失败`
          : `${outcome.passed}/${expected} 通过`}
      </div>
      <span
        className={
          outcome.failed > 0 ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'
        }
      >
        失败 {outcome.failed} 次
      </span>
      <span
        className={
          outcome.unknown > 0 ? 'text-xs text-warning' : 'text-xs text-muted-foreground'
        }
      >
        无法判定 {outcome.unknown} 次
      </span>
      {unknownChecks !== null && (
        <span
          className={
            unknownChecks > 0 ? 'text-xs text-warning' : 'text-xs text-muted-foreground'
          }
        >
          缺证检查 {unknownChecks} 项
        </span>
      )}
      {partialPass ? (
        <span className="text-xs text-warning">{runOutcomeNextStep(run, outcome)}</span>
      ) : (
        <span className="text-xs text-muted-foreground">
          下一步：{runOutcomeNextStep(run, outcome)}
        </span>
      )}
    </div>
  )
}

export function RunTable({ runs }: { runs: RunListItem[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>运行</TableHead>
          <TableHead>单次结论</TableHead>
          <TableHead>范围</TableHead>
          <TableHead>被测对象 / 被测版本</TableHead>
          <TableHead>测试集 / 执行方式</TableHead>
          <TableHead>执行进度</TableHead>
          <TableHead>创建时间</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {runs.map((run) => (
          <TableRow key={run.id}>
            <TableCell>
              <div className="flex items-center gap-1">
                <RunLink runId={run.id} short className="font-medium" />
                <CopyButton value={run.id} label="复制运行 ID" />
              </div>
            </TableCell>
            <TableCell><RunConclusion run={run} /></TableCell>
            <TableCell className="text-xs">
              {selectionLabel(run.selection)}
              {run.selection.kind === 'failed' && (
                <div className="mt-1 text-muted-foreground">
                  原运行 <RunLink runId={run.selection.parent_run_id} short />
                </div>
              )}
            </TableCell>
            <TableCell className="max-w-36">
              <div className="truncate" title={run.system.id}>{run.system.name}</div>
              <div className="truncate font-mono text-xs text-muted-foreground" title={run.build.build}>
                {run.build.build}
              </div>
            </TableCell>
            <TableCell className="max-w-48 text-xs">
              <div className="flex gap-1 font-mono">
                <span className="truncate" title={run.suite.id}>{run.suite.id}</span>
                v{run.suite.version}
              </div>
              <div
                className="mt-1 truncate text-muted-foreground"
                title={run.source.kind === 'live' ? executionModeLabel(run.execution_mode) : sourceLabel(run.source)}
              >
                {run.source.kind === 'live' ? executionModeLabel(run.execution_mode) : sourceLabel(run.source)}
              </div>
            </TableCell>
            <TableCell>
              <StatusBadge meta={runStateMeta} code={run.state} />
              <div className="mt-1 text-xs text-muted-foreground tabular-nums">
                {run.settled} / {run.expected}
              </div>
              {isActive(run.state) && run.source.kind === 'live' && (
                <CancelRunAction run={run} />
              )}
            </TableCell>
            <TableCell className="max-w-32 text-xs whitespace-normal text-muted-foreground tabular-nums">
              {formatMs(run.created_ms)}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}
