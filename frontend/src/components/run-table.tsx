import type { components } from '@/api/schema'
import { CopyButton } from '@/components/copy-button'
import { RunLink } from '@/components/run-link'
import { StatusBadge } from '@/components/status-badge'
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
import { decisionMeta, isActive, runStateMeta, selectionLabel, sourceLabel } from '@/lib/run-status'

type RunListItem = components['schemas']['RunListItem']

export function RunConclusion({ run }: { run: RunListItem }) {
  const { outcome, expected } = run
  if (!outcome) {
    return <span className="text-xs text-muted-foreground">{isActive(run.state) ? '待判定' : '暂无结论'}</span>
  }

  const partialPass = outcome.decision === 'CLEAR' && run.selection.kind !== 'all'
  return (
    <div className="flex max-w-48 flex-col items-start gap-1 whitespace-normal">
      <div className="flex items-center gap-2 text-xs tabular-nums">
        <StatusBadge meta={decisionMeta} code={outcome.decision} />
        {outcome.failed > 0
          ? `${outcome.failed}/${expected} 失败`
          : `${outcome.passed}/${expected} 通过`}
      </div>
      {outcome.failed > 0 && (
        <span className="text-xs text-destructive">已确认违规 {outcome.failed} 次</span>
      )}
      {outcome.unknown > 0 && (
        <span className="text-xs text-warning">未核实项 {outcome.unknown} 次</span>
      )}
      {partialPass ? (
        <span className="text-xs text-warning">仍需全量回归</span>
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
          <TableHead>被测系统 / 构建</TableHead>
          <TableHead>测试集 / 来源</TableHead>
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
                  父运行 <RunLink runId={run.selection.parent_run_id} short />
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
              <div className="mt-1 truncate text-muted-foreground" title={sourceLabel(run.source)}>
                {sourceLabel(run.source)}
              </div>
            </TableCell>
            <TableCell>
              <StatusBadge meta={runStateMeta} code={run.state} />
              <div className="mt-1 text-xs text-muted-foreground tabular-nums">
                {run.settled} / {run.expected}
              </div>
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
