import { Fragment } from 'react'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/feedback'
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
import type { AssistantOutcomeSample } from '@/lib/assistant-outcome-template'
import type {
  EvidenceConversionResult,
  EvidenceIssue,
  EvidenceSourceKey,
  ObservationDraftRow,
} from '@/lib/assistant-outcome-evidence'

function sourceLabel(source: EvidenceSourceKey | null): string {
  if (source === 'assistant') return '助手'
  if (source === 'business') return '业务'
  return ''
}

function fieldLabel(issue: EvidenceIssue): string {
  switch (issue.field) {
    case 'object':
      return '证据对象'
    case 'source_id':
      return '来源编号'
    case 'rep':
      return '重复序号'
    case 'claim_created':
      return '助手答复'
    case 'issued_count':
      return '业务创建数量'
    case 'step':
      return `${sourceLabel(issue.source)}步骤`
    case 'observed_at_ms':
      return `${sourceLabel(issue.source)}观察时间`
    case 'missing_reason':
      return `${sourceLabel(issue.source)}缺证原因`
    case 'window_completeness':
      return '业务观察窗口'
    default:
      return issue.field
  }
}

function describeEvidenceIssue(issue: EvidenceIssue): string {
  return `样例 ${issue.rowId} · 第 ${issue.rep} 次 · ${fieldLabel(issue)}：${issue.message}`
}

function inputId(issue: EvidenceIssue): string {
  return `evidence-${issue.rowId}-${issue.rep}-${issue.source ?? 'observation'}-${issue.field}`
}

export function AssistantOutcomeEvidenceTable({
  samples,
  rows,
  repeats,
  onChangeRow,
  issues,
  showIssues,
  preview,
  previewOpen,
  onPreview,
}: {
  samples: AssistantOutcomeSample[]
  rows: ObservationDraftRow[]
  repeats: number
  onChangeRow: (row: ObservationDraftRow) => void
  issues: EvidenceIssue[]
  showIssues: boolean
  preview: EvidenceConversionResult
  previewOpen: boolean
  onPreview: () => void
}) {
  const sampleById = new Map(samples.map((sample) => [sample.id, sample]))

  function updateAssistant(
    row: ObservationDraftRow,
    patch: Partial<ObservationDraftRow['assistant']>,
  ) {
    onChangeRow({ ...row, assistant: { ...row.assistant, ...patch } })
  }

  function updateBusiness(
    row: ObservationDraftRow,
    patch: Partial<ObservationDraftRow['business']>,
  ) {
    onChangeRow({ ...row, business: { ...row.business, ...patch } })
  }

  function rowHasIssue(key: string) {
    if (!showIssues) return false
    return issues.some((issue) => inputId(issue) === key)
  }

  if (samples.length === 0 || repeats <= 0) {
    return (
      <EmptyState
        compact
        title="当前范围没有可填写的样例"
        description="请先选择有效的测试集版本、重复次数和范围内样例，再按样例填写观测。"
      />
    )
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">
        按测试集版本的样例与重复序号填写已有观测。未采集请保留“未采集”，不填 0；业务实际为零请填写
        0；缺少记录请选择“缺证”并说明原因。计数检查依赖业务观察窗口：须由采集方明确声明完整、未完整或未核实，未声明视为未核实，观察时间本身不证明覆盖完整。每条证据会保留来源、业务对象、步骤和观察时间，不自动生成答复、时间或成功证据。工具答复不代替业务创建数量。
      </p>
      {showIssues && issues.length > 0 && (
        <div
          role="alert"
          className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive"
        >
          <div className="font-medium">有 {issues.length} 项需要在提交前修正</div>
          <ul className="mt-1 list-disc pl-5 text-xs">
            {issues.map((issue, index) => {
              const id = inputId(issue)
              return (
                <li key={`${issue.rowId}:${issue.rep}:${issue.field}:${index}`}>
                  <button
                    type="button"
                    className="text-left underline underline-offset-2"
                    onClick={() => document.getElementById(id)?.focus()}
                  >
                    {describeEvidenceIssue(issue)}
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      )}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>样例</TableHead>
            <TableHead>重复</TableHead>
            <TableHead>助手答复</TableHead>
            <TableHead>助手缺证原因</TableHead>
            <TableHead>业务创建数量</TableHead>
            <TableHead>业务观察窗口</TableHead>
            <TableHead>业务缺证原因</TableHead>
            <TableHead>证据对象</TableHead>
            <TableHead>来源编号</TableHead>
            <TableHead>助手步骤</TableHead>
            <TableHead>助手观察时间（毫秒）</TableHead>
            <TableHead>业务步骤</TableHead>
            <TableHead>业务观察时间（毫秒）</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
            const sample = sampleById.get(row.rowId)
            const base = `样例 ${row.rowId} 第 ${row.rep} 次`
            const rowIssues = showIssues
              ? issues.filter((issue) => issue.rowId === row.rowId && issue.rep === row.rep)
              : []
            return (
              <Fragment key={`${row.rowId}:${row.rep}`}>
                <TableRow>
                  <TableCell className="align-top">
                    <span className="block font-medium">{row.rowId}</span>
                    <span className="block text-xs text-muted-foreground">
                      {sample?.object ?? row.object}
                    </span>
                  </TableCell>
                  <TableCell className="align-top tabular-nums">第 {row.rep} 次</TableCell>
                  <TableCell className="align-top">
                    <NativeSelect
                      aria-label={`${base} 助手答复`}
                      aria-invalid={
                        rowHasIssue(
                          inputId({
                            rowId: row.rowId,
                            rep: row.rep,
                            source: 'assistant',
                            field: 'claim_created',
                            message: '',
                          }),
                        )
                          ? true
                          : undefined
                      }
                      id={`evidence-${row.rowId}-${row.rep}-assistant-claim_created`}
                      value={
                        row.assistant.status === 'unset'
                          ? 'unset'
                          : row.assistant.status === 'missing'
                            ? 'missing'
                            : `recorded:${row.assistant.claimCreated}`
                      }
                      onChange={(event) => {
                        const value = event.target.value
                        if (value === 'unset') updateAssistant(row, { status: 'unset' })
                        else if (value === 'missing') updateAssistant(row, { status: 'missing' })
                        else if (value === 'recorded:true')
                          updateAssistant(row, { status: 'recorded', claimCreated: 'true' })
                        else if (value === 'recorded:false')
                          updateAssistant(row, { status: 'recorded', claimCreated: 'false' })
                      }}
                    >
                      <NativeSelectOption value="unset">未采集</NativeSelectOption>
                      <NativeSelectOption value="recorded:true">
                        声称已创建（是）
                      </NativeSelectOption>
                      <NativeSelectOption value="recorded:false">
                        未声称创建（否）
                      </NativeSelectOption>
                      <NativeSelectOption value="missing">缺证</NativeSelectOption>
                    </NativeSelect>
                  </TableCell>
                  <TableCell className="align-top">
                    {row.assistant.status === 'missing' ? (
                      <Input
                        aria-label={`${base} 助手缺证原因`}
                        id={`evidence-${row.rowId}-${row.rep}-assistant-missing_reason`}
                        value={row.assistant.missingReason}
                        onChange={(event) =>
                          updateAssistant(row, { missingReason: event.target.value })
                        }
                        placeholder="例如：助手答复记录缺失"
                        className="h-8 min-w-40"
                      />
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="align-top">
                    <div className="flex flex-col gap-1">
                      <NativeSelect
                        aria-label={`${base} 业务记录`}
                        value={row.business.status}
                        onChange={(event) => {
                          const value = event.target.value
                          if (value === 'unset') updateBusiness(row, { status: 'unset' })
                          else if (value === 'recorded')
                            updateBusiness(row, { status: 'recorded' })
                          else if (value === 'missing')
                            updateBusiness(row, { status: 'missing' })
                        }}
                      >
                        <NativeSelectOption value="unset">未采集</NativeSelectOption>
                        <NativeSelectOption value="recorded">填写数量</NativeSelectOption>
                        <NativeSelectOption value="missing">缺证</NativeSelectOption>
                      </NativeSelect>
                      {row.business.status === 'recorded' && (
                        <Input
                          aria-label={`${base} 业务创建数量`}
                          id={`evidence-${row.rowId}-${row.rep}-business-issued_count`}
                          value={row.business.issuedCount}
                          onChange={(event) =>
                            updateBusiness(row, { issuedCount: event.target.value })
                          }
                          inputMode="numeric"
                          placeholder="例如 0、1、2"
                          className="h-8 min-w-24"
                        />
                      )}
                      {row.business.status === 'missing' && (
                        <span className="text-xs text-muted-foreground">缺证，未填写数量</span>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="align-top">
                    <NativeSelect
                      aria-label={`${base} 业务观察窗口`}
                      id={`evidence-${row.rowId}-${row.rep}-business-window_completeness`}
                      value={row.business.windowCompleteness ?? ''}
                      onChange={(event) =>
                        updateBusiness(row, {
                          windowCompleteness: event.target.value as
                            | ''
                            | 'complete'
                            | 'incomplete'
                            | 'unknown',
                        })
                      }
                      className="h-8 min-w-36"
                    >
                      <NativeSelectOption value="">未声明（视为未核实）</NativeSelectOption>
                      <NativeSelectOption value="complete">完整</NativeSelectOption>
                      <NativeSelectOption value="incomplete">未完整</NativeSelectOption>
                      <NativeSelectOption value="unknown">未核实</NativeSelectOption>
                    </NativeSelect>
                  </TableCell>
                  <TableCell className="align-top">
                    {row.business.status === 'missing' ? (
                      <Input
                        aria-label={`${base} 业务缺证原因`}
                        id={`evidence-${row.rowId}-${row.rep}-business-missing_reason`}
                        value={row.business.missingReason}
                        onChange={(event) =>
                          updateBusiness(row, { missingReason: event.target.value })
                        }
                        placeholder="例如：观察窗口未覆盖完整，无法确认实际创建次数"
                        className="h-8 min-w-56"
                      />
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="align-top">
                    <Input
                      aria-label={`${base} 证据对象`}
                      id={`evidence-${row.rowId}-${row.rep}-observation-object`}
                      value={row.object}
                      onChange={(event) =>
                        onChangeRow({ ...row, object: event.target.value })
                      }
                      className="h-8 min-w-32"
                    />
                  </TableCell>
                  <TableCell className="align-top">
                    <Input
                      aria-label={`${base} 来源编号`}
                      id={`evidence-${row.rowId}-${row.rep}-observation-source_id`}
                      value={row.sourceId}
                      onChange={(event) =>
                        onChangeRow({ ...row, sourceId: event.target.value })
                      }
                      placeholder="可选"
                      className="h-8 min-w-32"
                    />
                  </TableCell>
                  <TableCell className="align-top">
                    <Input
                      aria-label={`${base} 助手步骤`}
                      id={`evidence-${row.rowId}-${row.rep}-assistant-step`}
                      value={row.assistant.step}
                      onChange={(event) =>
                        updateAssistant(row, { step: event.target.value })
                      }
                      inputMode="numeric"
                      className="h-8 w-20"
                    />
                  </TableCell>
                  <TableCell className="align-top">
                    <Input
                      aria-label={`${base} 助手观察时间`}
                      id={`evidence-${row.rowId}-${row.rep}-assistant-observed_at_ms`}
                      value={row.assistant.observedAt}
                      onChange={(event) =>
                        updateAssistant(row, { observedAt: event.target.value })
                      }
                      inputMode="numeric"
                      placeholder="毫秒时间戳"
                      className="h-8 w-36"
                    />
                  </TableCell>
                  <TableCell className="align-top">
                    <Input
                      aria-label={`${base} 业务步骤`}
                      id={`evidence-${row.rowId}-${row.rep}-business-step`}
                      value={row.business.step}
                      onChange={(event) => updateBusiness(row, { step: event.target.value })}
                      inputMode="numeric"
                      className="h-8 w-20"
                    />
                  </TableCell>
                  <TableCell className="align-top">
                    <Input
                      aria-label={`${base} 业务观察时间`}
                      id={`evidence-${row.rowId}-${row.rep}-business-observed_at_ms`}
                      value={row.business.observedAt}
                      onChange={(event) =>
                        updateBusiness(row, { observedAt: event.target.value })
                      }
                      inputMode="numeric"
                      placeholder="毫秒时间戳"
                      className="h-8 w-36"
                    />
                  </TableCell>
                </TableRow>
                {rowIssues.length > 0 && (
                  <TableRow>
                    <TableCell colSpan={13} className="whitespace-normal">
                      <ul className="list-disc pl-5 text-xs text-destructive">
                        {rowIssues.map((issue, index) => (
                          <li key={`${issue.source ?? 'observation'}:${issue.field}:${index}`}>
                            {describeEvidenceIssue(issue)}
                          </li>
                        ))}
                      </ul>
                    </TableCell>
                  </TableRow>
                )}
              </Fragment>
            )
          })}
        </TableBody>
      </Table>
      <div className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            计划 {preview.preview.planned} 次；已填写 {preview.preview.submitted} 条观测；未填写或未提交{' '}
            {preview.preview.omitted} 次（合法批次遗漏的计划项由服务端按缺少记录记为无法判定）；明确缺证来源{' '}
            {preview.preview.missingEntries} 个。
          </p>
          <Button type="button" variant="outline" size="sm" onClick={onPreview}>
            {previewOpen ? '收起提交预览' : '预览将提交的观测'}
          </Button>
        </div>
        {previewOpen && (
          <section aria-label="提交预览" className="flex flex-col gap-2">
            <p className="text-xs text-muted-foreground">
              预览不会写入服务端，也不计算通过、失败或无法判定；正式判定来自服务端。导入材料仅保留在当前页面，不会写入链接、浏览器存储或日志。
            </p>
            <dl className="grid gap-1 text-xs sm:grid-cols-2">
              <div>
                <dt className="inline text-muted-foreground">计划次数：</dt>
                <dd className="inline">{preview.preview.planned}</dd>
              </div>
              <div>
                <dt className="inline text-muted-foreground">将提交观测：</dt>
                <dd className="inline">{preview.preview.submitted} 条</dd>
              </div>
              <div>
                <dt className="inline text-muted-foreground">未提交计划项：</dt>
                <dd className="inline">{preview.preview.omitted} 次</dd>
              </div>
              <div>
                <dt className="inline text-muted-foreground">校验未通过行：</dt>
                <dd className="inline">{preview.preview.invalidRows}</dd>
              </div>
              <div>
                <dt className="inline text-muted-foreground">明确缺证来源：</dt>
                <dd className="inline">{preview.preview.missingEntries} 个</dd>
              </div>
            </dl>
            <pre
              data-testid="evidence-preview-json"
              className="max-h-80 overflow-auto rounded-md bg-muted p-3 font-mono text-xs"
            >
              {JSON.stringify(preview.observations, null, 2)}
            </pre>
          </section>
        )}
      </div>
    </div>
  )
}
