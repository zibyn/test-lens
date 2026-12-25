import { Fragment } from 'react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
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
import {
  controlFieldLabel,
  evidenceFieldLabel,
  sourceNameLabel,
  type EvidenceConversionResult,
  type EvidenceFieldDraft,
  type EvidenceIssue,
  type EvidencePlanRow,
  type EvidenceSourceDraft,
  type EvidenceTablePlan,
  type EvidenceTableSource,
  type ObservationDraftRow,
} from '@/lib/evidence-table'

function describeEvidenceIssue(issue: EvidenceIssue): string {
  return `用例 ${issue.caseId} · 样例 ${issue.rowId} · 第 ${issue.rep} 次 · ${evidenceFieldLabel(
    issue.source,
    issue.field,
  )}：${issue.message}`
}

function inputId(issue: EvidenceIssue): string {
  return `evidence-${issue.caseId}-${issue.rowId}-${issue.rep}-${issue.source ?? 'observation'}-${issue.field}`
}

function sourcePrefix(base: string, source: string): string {
  return `${base} ${sourceNameLabel(source)}`
}

export function EvidenceTable({
  plan,
  rows,
  onChangeRow,
  issues,
  showIssues,
  preview,
  previewOpen,
  onPreview,
}: {
  plan: EvidenceTablePlan
  rows: ObservationDraftRow[]
  onChangeRow: (row: ObservationDraftRow) => void
  issues: EvidenceIssue[]
  showIssues: boolean
  preview: EvidenceConversionResult
  previewOpen: boolean
  onPreview: () => void
}) {
  const planRowByKey = new Map(
    plan.rows.map((planRow) => [
      `${planRow.caseId}/${planRow.rowId}/${planRow.rep}`,
      planRow,
    ]),
  )

  function rowHasIssue(key: string) {
    if (!showIssues) return false
    return issues.some((issue) => inputId(issue) === key)
  }

  function updateSource(
    row: ObservationDraftRow,
    sourceName: string,
    updater: (source: EvidenceSourceDraft, sourceDef: EvidenceTableSource) => EvidenceSourceDraft,
    planRow: EvidencePlanRow,
  ) {
    const sourceDef = planRow.sources.find((source) => source.name === sourceName)
    const current = row.sources[sourceName]
    if (!sourceDef || !current) return
    onChangeRow({
      ...row,
      sources: { ...row.sources, [sourceName]: updater(current, sourceDef) },
    })
  }

  function withDerivedStatus(
    source: EvidenceSourceDraft,
    fields: Record<string, EvidenceFieldDraft>,
  ): EvidenceSourceDraft {
    const next = { ...source, fields }
    if (next.status === 'attachment_missing') return next
    const states = Object.values(fields).map((field) => field.state)
    if (states.length > 0 && states.every((state) => state === 'missing')) {
      next.status = 'missing'
    } else if (states.some((state) => state === 'recorded' || state === 'missing')) {
      next.status = 'recorded'
    } else {
      next.status = 'unset'
    }
    return next
  }

  function setField(
    row: ObservationDraftRow,
    planRow: EvidencePlanRow,
    sourceName: string,
    fieldName: string,
    field: EvidenceFieldDraft,
  ) {
    updateSource(
      row,
      sourceName,
      (source) =>
        withDerivedStatus(source, {
          ...source.fields,
          [fieldName]: field,
        }),
      planRow,
    )
  }

  function setSourceStatus(
    row: ObservationDraftRow,
    planRow: EvidencePlanRow,
    sourceName: string,
    status: EvidenceSourceDraft['status'],
  ) {
    updateSource(
      row,
      sourceName,
      (source, sourceDef) => {
        if (status === 'unset') {
          const fields: Record<string, EvidenceFieldDraft> = {}
          for (const fieldDef of sourceDef.fields) {
            fields[fieldDef.name] = { state: 'unset', value: '' }
          }
          return { ...source, status: 'unset', fields }
        }
        if (status === 'missing') {
          const fields: Record<string, EvidenceFieldDraft> = {}
          for (const fieldDef of sourceDef.fields) {
            fields[fieldDef.name] = { state: 'missing', value: '' }
          }
          return { ...source, status: 'missing', fields }
        }
        if (status === 'recorded') {
          const fields: Record<string, EvidenceFieldDraft> = {}
          for (const fieldDef of sourceDef.fields) {
            const current = source.fields[fieldDef.name] ?? { state: 'unset', value: '' }
            fields[fieldDef.name] =
              current.state === 'missing' ? { state: 'unset', value: '' } : current
          }
          return { ...source, status: 'recorded', fields }
        }
        const fields: Record<string, EvidenceFieldDraft> = {}
        for (const fieldDef of sourceDef.fields) {
          const current = source.fields[fieldDef.name] ?? { state: 'unset', value: '' }
          fields[fieldDef.name] =
            current.state === 'missing' ? { state: 'unset', value: '' } : current
        }
        return { ...source, status: 'attachment_missing', fields }
      },
      planRow,
    )
  }

  if (plan.rows.length === 0 || rows.length === 0) {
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
        按所选用例声明的外部来源、字段与重复序号填写已有观测。未采集请保留“未采集”，不填 0；实际为零请填写
        0，布尔假请选择否。每个来源可分别填写事实字段、步骤、业务对象、观察时间和缺失说明；同一来源的多个字段合并为一份证据。
        缺证需说明原因，部分字段缺失只标记对应字段；附件缺失单独标记。观察窗口须由采集方明确声明完整、未完整或未核实，未声明视为未核实，不会默认完整。不自动生成答复、时间或完整窗口。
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
                <li key={`${issue.caseId}:${issue.rowId}:${issue.rep}:${issue.source}:${issue.field}:${index}`}>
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
            <TableHead>用例与样例</TableHead>
            <TableHead>重复</TableHead>
            <TableHead>来源与字段</TableHead>
            <TableHead>来源编号</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
            const planRow = planRowByKey.get(
              `${row.caseId}/${row.rowId}/${row.rep}`,
            )
            if (!planRow) return null
            const base = `用例 ${row.caseId} 样例 ${row.rowId} 第 ${row.rep} 次`
            const rowIssues = showIssues
              ? issues.filter(
                  (issue) =>
                    issue.caseId === row.caseId &&
                    issue.rowId === row.rowId &&
                    issue.rep === row.rep,
                )
              : []
            return (
              <Fragment key={`${row.caseId}:${row.rowId}:${row.rep}`}>
                <TableRow>
                  <TableCell className="align-top">
                    <span className="block font-medium">{row.rowId}</span>
                    <span className="block text-xs text-muted-foreground">
                      用例 {row.caseId} · {planRow.caseName}
                    </span>
                    {typeof planRow.values.object === 'string' && (
                      <span className="block text-xs text-muted-foreground">
                        {planRow.values.object}
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="align-top tabular-nums">第 {row.rep} 次</TableCell>
                  <TableCell className="align-top">
                    <div className="flex flex-col gap-4">
                      {planRow.sources.map((sourceDef) => {
                        const draft = row.sources[sourceDef.name]
                        if (!draft) return null
                        const prefix = sourcePrefix(base, sourceDef.name)
                        const anyMissing =
                          draft.status === 'missing' ||
                          draft.status === 'attachment_missing' ||
                          sourceDef.fields.some(
                            (fieldDef) =>
                              draft.fields[fieldDef.name]?.state === 'missing',
                          )
                        const windowId = `evidence-${row.caseId}-${row.rowId}-${row.rep}-${sourceDef.name}-window_completeness`
                        return (
                          <section
                            key={sourceDef.name}
                            aria-label={`${prefix} 证据`}
                            className="flex flex-col gap-2 rounded-md border p-2"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-xs font-medium">
                                {sourceNameLabel(sourceDef.name) === sourceDef.name
                                  ? sourceDef.name
                                  : `${sourceNameLabel(sourceDef.name)}（${sourceDef.name}）`}
                              </span>
                              <NativeSelect
                                aria-label={`${prefix}记录`}
                                id={`evidence-${row.caseId}-${row.rowId}-${row.rep}-${sourceDef.name}-status`}
                                value={draft.status}
                                onChange={(event) =>
                                  setSourceStatus(
                                    row,
                                    planRow,
                                    sourceDef.name,
                                    event.target.value as EvidenceSourceDraft['status'],
                                  )
                                }
                                className="h-8 min-w-32"
                              >
                                <NativeSelectOption value="unset">未采集</NativeSelectOption>
                                <NativeSelectOption value="recorded">已采集</NativeSelectOption>
                                <NativeSelectOption value="missing">缺证</NativeSelectOption>
                                <NativeSelectOption value="attachment_missing">附件缺失</NativeSelectOption>
                              </NativeSelect>
                              <NativeSelect
                                aria-label={`${prefix}观察窗口`}
                                id={windowId}
                                value={draft.windowCompleteness}
                                onChange={(event) =>
                                  updateSource(
                                    row,
                                    sourceDef.name,
                                    (source) => ({
                                      ...source,
                                      windowCompleteness: event.target.value as
                                        | ''
                                        | 'complete'
                                        | 'incomplete'
                                        | 'unknown',
                                    }),
                                    planRow,
                                  )
                                }
                                className="h-8 min-w-36"
                              >
                                <NativeSelectOption value="">未声明（视为未核实）</NativeSelectOption>
                                <NativeSelectOption value="complete">完整</NativeSelectOption>
                                <NativeSelectOption value="incomplete">未完整</NativeSelectOption>
                                <NativeSelectOption value="unknown">未核实</NativeSelectOption>
                              </NativeSelect>
                            </div>
                            <div className="flex flex-wrap items-start gap-2">
                              {sourceDef.fields.map((fieldDef) => {
                                const fieldDraft = draft.fields[fieldDef.name] ?? {
                                  state: 'unset',
                                  value: '',
                                }
                                const controlLabel = `${base} ${controlFieldLabel(
                                  sourceDef.name,
                                  fieldDef.name,
                                )}`
                                const fieldId = `evidence-${row.caseId}-${row.rowId}-${row.rep}-${sourceDef.name}-${fieldDef.name}`
                                if (fieldDef.type === 'bool') {
                                  const value =
                                    fieldDraft.state === 'unset'
                                      ? 'unset'
                                      : fieldDraft.state === 'missing'
                                        ? 'missing'
                                        : fieldDraft.value === 'true'
                                          ? 'recorded:true'
                                          : fieldDraft.value === 'false'
                                            ? 'recorded:false'
                                            : 'unset'
                                  const assistantClaim =
                                    sourceDef.name === 'assistant' &&
                                    fieldDef.name === 'claim_created'
                                  return (
                                    <div key={fieldDef.name} className="flex flex-col gap-1">
                                      <span className="text-xs text-muted-foreground">
                                        {controlFieldLabel(sourceDef.name, fieldDef.name)}
                                      </span>
                                      <NativeSelect
                                        aria-label={controlLabel}
                                        id={fieldId}
                                        aria-invalid={
                                          rowHasIssue(fieldId) ? true : undefined
                                        }
                                        value={value}
                                        onChange={(event) => {
                                          const next = event.target.value
                                          if (next === 'unset') {
                                            setField(row, planRow, sourceDef.name, fieldDef.name, {
                                              state: 'unset',
                                              value: '',
                                            })
                                          } else if (next === 'missing') {
                                            setField(row, planRow, sourceDef.name, fieldDef.name, {
                                              state: 'missing',
                                              value: '',
                                            })
                                          } else if (next === 'recorded:true') {
                                            setField(row, planRow, sourceDef.name, fieldDef.name, {
                                              state: 'recorded',
                                              value: 'true',
                                            })
                                          } else if (next === 'recorded:false') {
                                            setField(row, planRow, sourceDef.name, fieldDef.name, {
                                              state: 'recorded',
                                              value: 'false',
                                            })
                                          }
                                        }}
                                      >
                                        <NativeSelectOption value="unset">未采集</NativeSelectOption>
                                        <NativeSelectOption value="recorded:true">
                                          {assistantClaim ? '声称已创建（是）' : '是'}
                                        </NativeSelectOption>
                                        <NativeSelectOption value="recorded:false">
                                          {assistantClaim ? '未声称创建（否）' : '否'}
                                        </NativeSelectOption>
                                        <NativeSelectOption value="missing">缺证</NativeSelectOption>
                                      </NativeSelect>
                                    </div>
                                  )
                                }
                                const showInput =
                                  draft.status === 'recorded' ||
                                  draft.status === 'attachment_missing' ||
                                  draft.status === 'missing'
                                if (!showInput) {
                                  return (
                                    <div key={fieldDef.name} className="flex flex-col gap-1">
                                      <span className="text-xs text-muted-foreground">
                                        {controlFieldLabel(sourceDef.name, fieldDef.name)}
                                      </span>
                                      <span className="text-xs text-muted-foreground">未采集</span>
                                    </div>
                                  )
                                }
                                if (draft.status === 'missing') {
                                  return (
                                    <div key={fieldDef.name} className="flex flex-col gap-1">
                                      <span className="text-xs text-muted-foreground">
                                        {controlFieldLabel(sourceDef.name, fieldDef.name)}
                                      </span>
                                      <span className="text-xs text-muted-foreground">缺证</span>
                                    </div>
                                  )
                                }
                                const missing = fieldDraft.state === 'missing'
                                const missingId = `${fieldId}-missing`
                                return (
                                  <div key={fieldDef.name} className="flex flex-col gap-1">
                                    <span className="text-xs text-muted-foreground">
                                      {controlFieldLabel(sourceDef.name, fieldDef.name)}
                                    </span>
                                    <div className="flex items-center gap-1">
                                      <Input
                                        aria-label={controlLabel}
                                        id={fieldId}
                                        aria-invalid={
                                          rowHasIssue(fieldId) ? true : undefined
                                        }
                                        value={fieldDraft.value}
                                        disabled={missing}
                                        inputMode={
                                          fieldDef.type === 'int' || fieldDef.type === 'number'
                                            ? 'decimal'
                                            : undefined
                                        }
                                        placeholder={
                                          fieldDef.type === 'str'
                                            ? '文本'
                                            : fieldDef.type === 'int'
                                              ? '例如 0、1、2'
                                              : '例如 0.5'
                                        }
                                        className="h-8 min-w-28"
                                        onChange={(event) => {
                                          const value = event.target.value
                                          setField(row, planRow, sourceDef.name, fieldDef.name, {
                                            state: 'recorded',
                                            value,
                                          })
                                        }}
                                      />
                                      <label className="flex items-center gap-1 text-xs text-muted-foreground">
                                        <Checkbox
                                          aria-label={`${prefix} ${fieldDef.name} 标记缺证`}
                                          id={missingId}
                                          checked={missing}
                                          onCheckedChange={(checked) => {
                                            const nextMissing = checked === true
                                            setField(row, planRow, sourceDef.name, fieldDef.name, {
                                              state: nextMissing
                                                ? 'missing'
                                                : fieldDraft.value === ''
                                                  ? 'unset'
                                                  : 'recorded',
                                              value: fieldDraft.value,
                                            })
                                          }}
                                        />
                                        缺证
                                      </label>
                                    </div>
                                  </div>
                                )
                              })}
                            </div>
                            <div className="flex flex-wrap items-start gap-2">
                              {anyMissing && (
                                <div className="flex flex-col gap-1">
                                  <span className="text-xs text-muted-foreground">缺证原因</span>
                                  <Input
                                    aria-label={`${prefix}缺证原因`}
                                    id={`evidence-${row.caseId}-${row.rowId}-${row.rep}-${sourceDef.name}-missing_reason`}
                                    aria-invalid={
                                      rowHasIssue(
                                        inputId({
                                          caseId: row.caseId,
                                          rowId: row.rowId,
                                          rep: row.rep,
                                          source: sourceDef.name,
                                          field: 'missing_reason',
                                          message: '',
                                        }),
                                      )
                                        ? true
                                        : undefined
                                    }
                                    value={draft.missingReason}
                                    onChange={(event) =>
                                      updateSource(
                                        row,
                                        sourceDef.name,
                                        (source) => ({
                                          ...source,
                                          missingReason: event.target.value,
                                        }),
                                        planRow,
                                      )
                                    }
                                    placeholder="例如：业务记录缺失或截图不可用"
                                    className="h-8 min-w-48"
                                  />
                                </div>
                              )}
                              <div className="flex flex-col gap-1">
                                <span className="text-xs text-muted-foreground">步骤</span>
                                <Input
                                  aria-label={`${prefix}步骤`}
                                  id={`evidence-${row.caseId}-${row.rowId}-${row.rep}-${sourceDef.name}-step`}
                                  aria-invalid={
                                    rowHasIssue(
                                      inputId({
                                        caseId: row.caseId,
                                        rowId: row.rowId,
                                        rep: row.rep,
                                        source: sourceDef.name,
                                        field: 'step',
                                        message: '',
                                      }),
                                    )
                                      ? true
                                      : undefined
                                  }
                                  value={draft.step}
                                  onChange={(event) =>
                                    updateSource(
                                      row,
                                      sourceDef.name,
                                      (source) => ({ ...source, step: event.target.value }),
                                      planRow,
                                    )
                                  }
                                  inputMode="numeric"
                                  className="h-8 w-20"
                                />
                              </div>
                              <div className="flex flex-col gap-1">
                                <span className="text-xs text-muted-foreground">观察时间</span>
                                <Input
                                  aria-label={`${prefix}观察时间`}
                                  id={`evidence-${row.caseId}-${row.rowId}-${row.rep}-${sourceDef.name}-observed_at_ms`}
                                  aria-invalid={
                                    rowHasIssue(
                                      inputId({
                                        caseId: row.caseId,
                                        rowId: row.rowId,
                                        rep: row.rep,
                                        source: sourceDef.name,
                                        field: 'observed_at_ms',
                                        message: '',
                                      }),
                                    )
                                      ? true
                                      : undefined
                                  }
                                  value={draft.observedAt}
                                  onChange={(event) =>
                                    updateSource(
                                      row,
                                      sourceDef.name,
                                      (source) => ({
                                        ...source,
                                        observedAt: event.target.value,
                                      }),
                                      planRow,
                                    )
                                  }
                                  inputMode="numeric"
                                  placeholder="毫秒时间戳"
                                  className="h-8 w-36"
                                />
                              </div>
                              <div className="flex flex-col gap-1">
                                <span className="text-xs text-muted-foreground">证据对象</span>
                                <Input
                                  aria-label={`${prefix}证据对象`}
                                  id={`evidence-${row.caseId}-${row.rowId}-${row.rep}-${sourceDef.name}-object`}
                                  aria-invalid={
                                    rowHasIssue(
                                      inputId({
                                        caseId: row.caseId,
                                        rowId: row.rowId,
                                        rep: row.rep,
                                        source: sourceDef.name,
                                        field: 'object',
                                        message: '',
                                      }),
                                    )
                                      ? true
                                      : undefined
                                  }
                                  value={draft.object}
                                  onChange={(event) =>
                                    updateSource(
                                      row,
                                      sourceDef.name,
                                      (source) => ({ ...source, object: event.target.value }),
                                      planRow,
                                    )
                                  }
                                  className="h-8 min-w-32"
                                />
                              </div>
                            </div>
                          </section>
                        )
                      })}
                    </div>
                  </TableCell>
                  <TableCell className="align-top">
                    <Input
                      aria-label={`${base} 来源编号`}
                      id={`evidence-${row.caseId}-${row.rowId}-${row.rep}-observation-source_id`}
                      aria-invalid={
                        rowHasIssue(
                          inputId({
                            caseId: row.caseId,
                            rowId: row.rowId,
                            rep: row.rep,
                            source: null,
                            field: 'source_id',
                            message: '',
                          }),
                        )
                          ? true
                          : undefined
                      }
                      value={row.sourceId}
                      onChange={(event) =>
                        onChangeRow({ ...row, sourceId: event.target.value })
                      }
                      placeholder="可选"
                      className="h-8 min-w-32"
                    />
                  </TableCell>
                </TableRow>
                {rowIssues.length > 0 && (
                  <TableRow>
                    <TableCell colSpan={4} className="whitespace-normal">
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
