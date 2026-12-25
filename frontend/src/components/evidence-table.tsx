import { UploadIcon } from 'lucide-react'
import { Fragment, useMemo, useState, type ChangeEvent } from 'react'
import type { components } from '@/api/schema'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { EmptyState, ErrorAlert } from '@/components/feedback'
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import {
  NativeSelect,
  NativeSelectOptGroup,
  NativeSelectOption,
} from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'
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
  type ObservationPayload,
} from '@/lib/evidence-table'
import {
  OBSERVATION_CASE_TARGET,
  OBSERVATION_IGNORE_TARGET,
  OBSERVATION_MISSING_FIELDS_TARGET,
  OBSERVATION_MISSING_REASON_TARGET,
  OBSERVATION_OBJECT_TARGET,
  OBSERVATION_OBSERVED_AT_TARGET,
  OBSERVATION_REPEAT_TARGET,
  OBSERVATION_SAMPLE_TARGET,
  OBSERVATION_SOURCE_ID_TARGET,
  OBSERVATION_SOURCE_TARGET,
  OBSERVATION_STATUS_TARGET,
  OBSERVATION_STEP_TARGET,
  OBSERVATION_WINDOW_TARGET,
  applyObservationImport,
  observationImportIssueText,
  previewObservationImport,
  type ObservationColumnTarget,
  type ObservationImportEntry,
  type ObservationImportIssue,
} from '@/lib/observation-import'
import { parseSampleTable } from '@/lib/suite-samples'

export type PreviewObservationPayload = components['schemas']['PreviewObservation']
export type PreviewObservationResult = components['schemas']['SuiteDraftPreview']

export function observationToPreviewPayload(
  observation: ObservationPayload,
): PreviewObservationPayload {
  return {
    case_id: observation.case_id,
    row_id: observation.row_id,
    rep: 1,
    ...(observation.source_id !== undefined ? { source_id: observation.source_id } : {}),
    evidence: observation.evidence as unknown as NonNullable<
      PreviewObservationPayload['evidence']
    >,
  }
}

export function parsePreviewObservationText(
  text: string,
  mode: 'steps' | 'external',
): { ok: true; observation: PreviewObservationPayload } | { ok: false; message: string } {
  const trimmed = text.trim()
  if (trimmed === '') return { ok: false, message: '尚未提供观测，尚未试判。' }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error) {
    return {
      ok: false,
      message: `观测不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: '观测必须是 JSON 对象' }
  }
  const record = parsed as Record<string, unknown>
  const allowed = new Set([
    'case_id',
    'row_id',
    'rep',
    'source_id',
    'facts',
    'evidence',
    'execution_failed',
  ])
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      return { ok: false, message: `观测包含不支持的字段：${key}（不能直接指定判定结论）` }
    }
  }
  const hasEvidence = Array.isArray(record.evidence)
  if (record.evidence !== undefined && record.evidence !== null && !hasEvidence) {
    return { ok: false, message: 'evidence 必须是证据列表' }
  }
  if (mode === 'steps' && hasEvidence) {
    return { ok: false, message: '步骤来源请填写 source_id 与 facts，不使用 evidence 列表' }
  }
  const facts =
    record.facts === undefined ? {} : record.facts
  if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) {
    return { ok: false, message: 'facts 必须是按步骤分组的 JSON 对象' }
  }
  const sourceId = record.source_id
  if (sourceId !== undefined && (typeof sourceId !== 'string' || sourceId === '')) {
    return { ok: false, message: 'source_id 必须是非空文本' }
  }
  if (hasEvidence && Object.keys(facts as Record<string, unknown>).length > 0) {
    return { ok: false, message: 'evidence 与 facts 不能同时提供' }
  }
  if (!hasEvidence && typeof sourceId !== 'string') {
    return {
      ok: false,
      message: '请提供来源编号 source_id 与 facts，或外部来源的 evidence 列表',
    }
  }
  if (
    record.execution_failed !== undefined &&
    typeof record.execution_failed !== 'boolean'
  ) {
    return { ok: false, message: 'execution_failed 必须是布尔值' }
  }
  return {
    ok: true,
    observation: {
      rep: 1,
      ...(typeof sourceId === 'string' ? { source_id: sourceId } : {}),
      ...(hasEvidence
        ? {
            evidence: record.evidence as NonNullable<PreviewObservationPayload['evidence']>,
          }
        : { facts: facts as Record<string, unknown> }),
      ...(typeof record.execution_failed === 'boolean'
        ? { execution_failed: record.execution_failed }
        : {}),
    },
  }
}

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

const ENTRY_STATUS_LABELS: Record<ObservationImportEntry['status'], string> = {
  recorded: '已采集',
  partial_missing: '部分缺失事实',
  missing: '缺证',
  attachment_missing: '附件缺失',
}

const WINDOW_LABELS: Record<ObservationImportEntry['windowCompleteness'], string> = {
  '': '未声明',
  complete: '完整',
  incomplete: '未完整',
  unknown: '未核实',
}

function entryFactsText(entry: ObservationImportEntry): string {
  return Object.entries(entry.facts)
    .map(([name, value]) => `${name}=${value}`)
    .join(' · ')
}

export function ObservationImportPanel({
  plan,
  rows,
  onApplyRows,
  onDone,
  onCancel,
}: {
  plan: EvidenceTablePlan
  rows: ObservationDraftRow[]
  onApplyRows: (rows: Record<string, ObservationDraftRow>) => void
  onDone: (notice: string | null) => void
  onCancel: () => void
}) {
  const [text, setText] = useState('')
  const [mapping, setMapping] = useState<ObservationColumnTarget[] | undefined>(undefined)
  const [fileName, setFileName] = useState<string | null>(null)
  const [confirmIssues, setConfirmIssues] = useState<ObservationImportIssue[]>([])
  const [conflicts, setConflicts] = useState<string[]>([])

  const parsed = useMemo(() => parseSampleTable(text), [text])
  const preview = useMemo(
    () => previewObservationImport(plan, parsed, mapping),
    [plan, parsed, mapping],
  )
  const sourceOptions = useMemo(() => {
    const sources = new Map<string, Set<string>>()
    for (const testCase of plan.cases) {
      for (const source of testCase.sources) {
        const fields = sources.get(source.name) ?? new Set<string>()
        for (const field of source.fields) fields.add(field.name)
        sources.set(source.name, fields)
      }
    }
    return [...sources.entries()].map(([name, fields]) => ({
      name,
      fields: [...fields],
    }))
  }, [plan])
  const issues = confirmIssues.length > 0 ? confirmIssues : preview.issues
  const constantParts = [
    preview.constants.caseId ? `用例=${preview.constants.caseId}` : null,
    preview.constants.rowId ? `样例=${preview.constants.rowId}` : null,
    preview.constants.rep !== null ? `重复=${preview.constants.rep}` : null,
    preview.constants.source ? `来源=${preview.constants.source}` : null,
  ].filter((part): part is string => part !== null)
  const textId = 'observation-import-text'
  const fileId = 'observation-import-file'

  function changeText(next: string) {
    setText(next)
    setMapping(undefined)
    setConfirmIssues([])
    setConflicts([])
  }

  async function readFile(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget
    const file = input.files?.[0]
    if (!file) return
    const content = await file.text()
    setFileName(file.name)
    changeText(content)
    input.value = ''
  }

  function changeTarget(columnIndex: number, value: string) {
    setMapping(
      preview.targets.map((target, index) =>
        index === columnIndex ? value : target,
      ),
    )
    setConfirmIssues([])
    setConflicts([])
  }

  function confirm(overwrite = false) {
    const result = applyObservationImport({
      plan,
      rows,
      table: parsed,
      mapping: preview.targets,
      overwrite,
    })
    if (!result.applied) {
      setConfirmIssues(result.preview.issues)
      return
    }
    setConfirmIssues([])
    if (result.conflicts.length > 0 && !overwrite) {
      onApplyRows(result.rows)
      setConflicts(result.conflicts)
      return
    }
    setConflicts([])
    onApplyRows(result.rows)
    onDone(result.notice)
  }

  return (
    <section
      className="flex flex-col gap-3 rounded-md border bg-muted/20 p-3"
      aria-label="批量导入观测表"
    >
      <div>
        <h4 className="text-sm font-medium">批量导入观测表</h4>
        <p className="text-xs text-muted-foreground">
          每行填写一个观测来源，按用例、样例、重复序号和来源映射列。粘贴带表头的表格（制表符或逗号分隔）或选择 UTF-8 CSV 文件；内容只在浏览器内解析，确认前不会改动观测表，也不会创建运行。
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={textId}>粘贴观测表格文本</FieldLabel>
          <Textarea
            id={textId}
            aria-label="粘贴观测表格文本"
            value={text}
            onChange={(event) => changeText(event.target.value)}
            placeholder={
              '粘贴带表头的多行文本，每行一个来源，例如：\n样例\t来源\t步骤\t证据对象\t观察时间\t窗口\t状态\t缺失字段\t缺证原因\t字段名'
            }
            className="min-h-24 font-mono text-xs"
            autoComplete="off"
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={fileId}>选择观测 CSV 文件</FieldLabel>
          <Input
            id={fileId}
            type="file"
            accept=".csv,text/csv,text/plain"
            aria-label="选择观测 CSV 文件"
            onChange={(event) => void readFile(event)}
          />
          <FieldDescription>
            {fileName
              ? `已读取 ${fileName}，内容已填入粘贴文本，可继续核对列映射。`
              : '选择文件后会在本地按 UTF-8 读取并填入粘贴文本。'}
          </FieldDescription>
        </Field>
      </div>

      {text.trim() !== '' && (
        <>
          {constantParts.length > 0 && (
            <p className="text-xs text-muted-foreground">
              当前范围唯一确定，已预选常量：{constantParts.join('、')}（映射了对应列时以列为准）。
            </p>
          )}
          <div className="flex flex-col gap-2">
            <div>
              <h5 className="text-sm font-medium">列映射</h5>
              <p className="text-xs text-muted-foreground">
                每列映射到用例、样例、重复、来源、来源字段或证据元数据。未匹配的列需要重新映射或选择忽略；不会按行号猜配，也不会自动补齐事实、观察时间或完整窗口。
              </p>
            </div>
            <div className="overflow-x-auto rounded-md border">
              <table className="w-full text-sm">
                <thead className="bg-muted/40">
                  <tr className="text-left text-xs font-medium">
                    <th className="px-2 py-2">表格列</th>
                    <th className="px-2 py-2">表头</th>
                    <th className="px-2 py-2">映射到</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.columns.map((column, columnIndex) => (
                    <tr key={`${column.column}-${column.header}`} className="border-t">
                      <td className="px-2 py-2 text-xs">第 {column.column} 列</td>
                      <td className="px-2 py-2 font-mono text-xs">
                        {column.header || '（空表头）'}
                      </td>
                      <td className="px-2 py-2">
                        <NativeSelect
                          size="sm"
                          aria-label={`观测列映射 第 ${column.column} 列`}
                          value={preview.targets[columnIndex] ?? ''}
                          onChange={(event) =>
                            changeTarget(columnIndex, event.target.value)
                          }
                          className="min-w-64"
                        >
                          <NativeSelectOption value="">
                            未处理（需映射或忽略）
                          </NativeSelectOption>
                          <NativeSelectOption value={OBSERVATION_IGNORE_TARGET}>
                            忽略
                          </NativeSelectOption>
                          <NativeSelectOptGroup label="定位与归属">
                            <NativeSelectOption value={OBSERVATION_CASE_TARGET}>
                              用例（{OBSERVATION_CASE_TARGET}）
                            </NativeSelectOption>
                            <NativeSelectOption value={OBSERVATION_SAMPLE_TARGET}>
                              样例（{OBSERVATION_SAMPLE_TARGET}）
                            </NativeSelectOption>
                            <NativeSelectOption value={OBSERVATION_REPEAT_TARGET}>
                              重复序号（{OBSERVATION_REPEAT_TARGET}）
                            </NativeSelectOption>
                            <NativeSelectOption value={OBSERVATION_SOURCE_TARGET}>
                              来源（{OBSERVATION_SOURCE_TARGET}）
                            </NativeSelectOption>
                            <NativeSelectOption value={OBSERVATION_SOURCE_ID_TARGET}>
                              来源编号（{OBSERVATION_SOURCE_ID_TARGET}）
                            </NativeSelectOption>
                          </NativeSelectOptGroup>
                          <NativeSelectOptGroup label="证据元数据">
                            <NativeSelectOption value={OBSERVATION_STEP_TARGET}>
                              步骤（{OBSERVATION_STEP_TARGET}）
                            </NativeSelectOption>
                            <NativeSelectOption value={OBSERVATION_OBJECT_TARGET}>
                              证据对象（{OBSERVATION_OBJECT_TARGET}）
                            </NativeSelectOption>
                            <NativeSelectOption value={OBSERVATION_OBSERVED_AT_TARGET}>
                              观察时间（{OBSERVATION_OBSERVED_AT_TARGET}）
                            </NativeSelectOption>
                            <NativeSelectOption value={OBSERVATION_WINDOW_TARGET}>
                              观察窗口（{OBSERVATION_WINDOW_TARGET}）
                            </NativeSelectOption>
                            <NativeSelectOption value={OBSERVATION_STATUS_TARGET}>
                              状态（{OBSERVATION_STATUS_TARGET}）
                            </NativeSelectOption>
                            <NativeSelectOption value={OBSERVATION_MISSING_FIELDS_TARGET}>
                              缺失字段（{OBSERVATION_MISSING_FIELDS_TARGET}）
                            </NativeSelectOption>
                            <NativeSelectOption value={OBSERVATION_MISSING_REASON_TARGET}>
                              缺证原因（{OBSERVATION_MISSING_REASON_TARGET}）
                            </NativeSelectOption>
                          </NativeSelectOptGroup>
                          {sourceOptions.map((source) => (
                            <NativeSelectOptGroup
                              key={source.name}
                              label={`来源字段：${source.name}`}
                            >
                              {source.fields.map((fieldName) => (
                                <NativeSelectOption
                                  key={`${source.name}.${fieldName}`}
                                  value={`${source.name}.${fieldName}`}
                                >
                                  {controlFieldLabel(source.name, fieldName)}（
                                  {source.name}.{fieldName}）
                                </NativeSelectOption>
                              ))}
                            </NativeSelectOptGroup>
                          ))}
                        </NativeSelect>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {issues.length > 0 && (
            <ErrorAlert>
              <div>
                <p>有 {issues.length} 项问题，修正前不会填入任何观测：</p>
                <ul className="mt-1 list-disc pl-5 text-xs">
                  {issues.map((issue, index) => (
                    <li key={`${issue.row ?? ''}-${issue.column ?? ''}-${index}`}>
                      {observationImportIssueText(issue)}
                    </li>
                  ))}
                </ul>
              </div>
            </ErrorAlert>
          )}

          <div className="flex flex-col gap-1 rounded-md border p-2 text-xs">
            <p className="text-muted-foreground">
              计划 {preview.preview.planned} 项 · 有效观测 {preview.preview.submitted} 条 ·
              未交 {preview.preview.omitted} 项 · 缺证 {preview.preview.missingEntries} 条（缺失字段{' '}
              {preview.preview.missingFields} 个） · 非法行 {preview.preview.invalidRows} 行
            </p>
            <p className="text-muted-foreground">
              缺证包括部分字段缺失与附件缺失；未交计划项由服务端按缺少记录处理，不补零或补成完整窗口。具体通过、失败或无法判定由服务端判定。
            </p>
          </div>

          {preview.entries.length > 0 && (
            <div className="flex flex-col gap-2">
              <h5 className="text-sm font-medium">
                {preview.canCommit
                  ? `将填入 ${preview.entries.length} 个来源观测（合并为 ${preview.preview.submitted} 条观测）`
                  : `候选观测 ${preview.entries.length} 个来源（修正问题后才能填入）`}
              </h5>
              <div className="overflow-x-auto rounded-md border">
                <table className="w-full text-sm">
                  <thead className="bg-muted/40">
                    <tr className="text-left text-xs font-medium">
                      <th className="px-2 py-2">原表行</th>
                      <th className="px-2 py-2">用例 / 样例 / 重复</th>
                      <th className="px-2 py-2">来源</th>
                      <th className="px-2 py-2">状态</th>
                      <th className="px-2 py-2">证据对象</th>
                      <th className="px-2 py-2">步骤</th>
                      <th className="px-2 py-2">观察时间</th>
                      <th className="px-2 py-2">观察窗口</th>
                      <th className="px-2 py-2">事实字段</th>
                      <th className="px-2 py-2">缺证</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.entries.map((entry) => (
                      <tr
                        key={`${entry.row}-${entry.source}`}
                        className="border-t align-top"
                      >
                        <td className="px-2 py-2 text-xs">第 {entry.row} 行</td>
                        <td className="px-2 py-2 font-mono text-xs">
                          {entry.caseId} / {entry.rowId} / {entry.rep}
                        </td>
                        <td className="px-2 py-2 text-xs">
                          {sourceNameLabel(entry.source) === entry.source
                            ? entry.source
                            : `${sourceNameLabel(entry.source)}（${entry.source}）`}
                        </td>
                        <td className="px-2 py-2 text-xs">
                          {ENTRY_STATUS_LABELS[entry.status]}
                        </td>
                        <td className="px-2 py-2 text-xs">{entry.object}</td>
                        <td className="px-2 py-2 text-xs tabular-nums">{entry.step}</td>
                        <td className="px-2 py-2 text-xs tabular-nums">
                          {entry.observedAt}
                        </td>
                        <td className="px-2 py-2 text-xs">
                          {WINDOW_LABELS[entry.windowCompleteness]}
                        </td>
                        <td className="whitespace-pre-wrap px-2 py-2 text-xs">
                          {entryFactsText(entry) || '（无）'}
                        </td>
                        <td className="whitespace-pre-wrap px-2 py-2 text-xs">
                          {[
                            entry.missingFields.length > 0
                              ? `缺失字段：${entry.missingFields.join('、')}`
                              : null,
                            entry.missingReason ? `原因：${entry.missingReason}` : null,
                          ]
                            .filter(Boolean)
                            .join('；') || '（无）'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {conflicts.length > 0 && (
            <ErrorAlert>
              <div className="flex flex-col gap-2">
                <p>
                  已填入未填写的计划项；以下已手动填写的计划项已保留未覆盖：
                  {conflicts.join('、')}。
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => confirm(true)}
                  >
                    覆盖这些计划项
                  </Button>
                  <Button type="button" size="sm" variant="outline" onClick={onCancel}>
                    关闭
                  </Button>
                </div>
              </div>
            </ErrorAlert>
          )}
        </>
      )}

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          disabled={!preview.canCommit}
          aria-label="确认填入观测表"
          onClick={() => confirm(false)}
        >
          <UploadIcon />
          确认填入观测表
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          取消
        </Button>
      </div>
    </section>
  )
}
