import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ErrorAlert } from '@/components/feedback'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { CHECKLIST_EVIDENCE, type ChecklistTemplateState } from '@/lib/checklist-template'
import { formatMs } from '@/lib/format'

export function ChecklistReadable({ state }: { state: ChecklistTemplateState }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="success">中文清单</Badge>
        <span className="text-sm font-medium">{state.name}</span>
      </div>
      <p className="text-sm text-muted-foreground">{state.goal}</p>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>样例 ID</TableHead>
            <TableHead>在哪个被测对象查</TableHead>
            <TableHead>查哪个被测版本记录编号</TableHead>
            <TableHead>期望的版本号</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {state.samples.map((sample, index) => (
            <TableRow key={`${sample.id}-${index}`}>
              <TableCell className="font-mono text-xs">{sample.id}</TableCell>
              <TableCell className="font-mono text-xs">{sample.systemId}</TableCell>
              <TableCell className="font-mono text-xs">{sample.buildId}</TableCell>
              <TableCell className="font-mono text-xs">{sample.expectedBuild}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <p className="text-xs text-muted-foreground">{CHECKLIST_EVIDENCE}</p>
    </div>
  )
}

export function DraftSaveStatus({
  draft,
}: {
  draft: {
    savedAt: number | null
    dirty: boolean
    saving: boolean
    saveError: string | null
    conflict: boolean
    retrySave: () => Promise<void>
    resolveConflictKeepMine: () => Promise<void>
  }
}) {
  const blocked = draft.saveError !== null || draft.conflict
  return (
    <div className="flex flex-col gap-2">
      {draft.savedAt !== null && !draft.dirty && !draft.saving && !blocked && (
        <p className="text-xs text-muted-foreground">草稿已保存 · {formatMs(draft.savedAt)}</p>
      )}
      {(draft.saving || draft.dirty) && !blocked && (
        <p className="text-xs text-muted-foreground">
          {draft.saving ? '正在保存草稿…' : '有未保存修改，正在保存…'}
        </p>
      )}
      {draft.conflict && (
        <ErrorAlert
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void draft.resolveConflictKeepMine()}
            >
              重新核对并保留当前输入
            </Button>
          }
        >
          草稿已在其他会话更新，请重新核对；当前输入已保留。
        </ErrorAlert>
      )}
      {draft.saveError && (
        <ErrorAlert
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void draft.retrySave()}
            >
              重试保存
            </Button>
          }
        >
          草稿保存失败：{draft.saveError}
        </ErrorAlert>
      )}
    </div>
  )
}
