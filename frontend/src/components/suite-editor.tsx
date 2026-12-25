import { PlusIcon, Trash2Icon, UploadIcon } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { formatApiError } from '@/api/client'
import {
  EvidenceTable,
  observationToPreviewPayload,
  parsePreviewObservationText,
  type PreviewObservationPayload,
  type PreviewObservationResult,
} from '@/components/evidence-table'
import { ErrorAlert } from '@/components/feedback'
import { SampleImportPanel } from '@/components/suite-sample-import'
import { readRegressionSources } from '@/lib/collect-regression'
import { DISCOVERY_BROWSER_OPS } from '@/lib/discovery-draft'
import {
  buildEvidenceTablePlan,
  convertEvidenceDraft,
  newObservationDraftRow,
  type EvidenceTablePlan,
  type ObservationDraftRow,
} from '@/lib/evidence-table'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'
import {
  COLUMN_TYPE_OPTIONS,
  FACT_TYPE_OPTIONS,
  HOSTED_ROLE_OPTIONS,
  OPS,
  autoSuiteName,
  checkRequiresWindow,
  columnLabel,
  describeCheck,
  describeCheckPreview,
  editorStateToDraftContent,
  emptyArg,
  expectedTypeForCheck,
  factTypeLabel,
  fieldLabel,
  getOp,
  isImplicitWindowProtected,
  newBlankCase,
  newEditorCheck,
  newEditorRow,
  newEditorStep,
  newExternalCase,
  newExternalCheck,
  newExternalField,
  newExternalSource,
  renameColumnInCase,
  type ColumnType,
  type EditorArgValue,
  type EditorCase,
  type EditorCheck,
  type EditorColumn,
  type EditorIssue,
  type EditorLocator,
  type EditorRow,
  type EditorSource,
  type EditorSourceField,
  type EditorStep,
  type SuiteEditorState,
} from '@/lib/suite-editor'

function issueAt(issues: EditorIssue[], path: string, showErrors: boolean): string | undefined {
  if (!showErrors) return undefined
  return issues.find((issue) => issue.path === path)?.message
}

function nextId(prefix: string, existing: string[]): string {
  const used = new Set(existing)
  let index = 1
  while (used.has(`${prefix}-${index}`)) index += 1
  return `${prefix}-${index}`
}

function describeCaseBasis(caseItem: EditorCase): string {
  if (caseItem.sources.length > 0) {
    const external = `外部事实来源：${caseItem.sources
      .map(
        (source) =>
          `${source.name || '（来源名）'}（${source.fields
            .map((field) => fieldLabel(field.name || '（字段）'))
            .join('、') || '还没有字段'}）`,
      )
      .join('；')}`
    if (caseItem.steps.length === 0) return external
    return `${external}；执行步骤：${caseItem.steps
      .map((step) => `${step.id || '（步骤 ID）'}：${getOp(step.uses)?.label ?? step.uses}`)
      .join('；')}`
  }
  if (caseItem.steps.length === 0) return '还没有执行步骤'
  return caseItem.steps
    .map((step) => `${step.id || '（步骤 ID）'}：${getOp(step.uses)?.label ?? step.uses}`)
    .join('；')
}

function caseIsExternal(caseItem: EditorCase): boolean {
  return caseItem.mode === 'external' || caseItem.sources.length > 0
}

function newCheckForCase(caseItem: EditorCase, id: string): EditorCheck {
  if (caseIsExternal(caseItem)) return newExternalCheck(caseItem, id)
  const firstStep = caseItem.steps[0]
  return newEditorCheck(firstStep?.uses ?? 'browser.open@1', firstStep?.id ?? '', id)
}

function sampleSummary(caseItem: EditorCase, row: EditorRow): string {
  if (caseItem.columns.length === 0) return '还没有输入字段'
  return caseItem.columns
    .map((column) => `${columnLabel(column.key)}：${row.values[column.key] || '（未填写）'}`)
    .join(' · ')
}

function ArgField({
  label,
  controlLabel,
  type,
  value,
  columns,
  onChange,
  error,
  idPrefix,
  allowRow = true,
}: {
  label: string
  controlLabel: string
  type: ColumnType
  value: EditorArgValue
  columns: EditorColumn[]
  onChange: (next: EditorArgValue) => void
  error?: string
  idPrefix: string
  allowRow?: boolean
}) {
  const matchingColumns = columns.filter((column) => column.type === type)
  const sourceId = `${idPrefix}-source`
  const literalId = `${idPrefix}-literal`
  const rowId = `${idPrefix}-row`
  if (!allowRow) {
    return (
      <Field data-invalid={error ? true : undefined}>
        <div className="text-xs font-medium text-muted-foreground">{label}</div>
        {type === 'bool' ? (
          <NativeSelect
            id={literalId}
            aria-label={controlLabel}
            size="sm"
            value={value.literal}
            onChange={(event) => onChange({ ...value, literal: event.target.value })}
          >
            <NativeSelectOption value="">请选择</NativeSelectOption>
            <NativeSelectOption value="true">是（true）</NativeSelectOption>
            <NativeSelectOption value="false">否（false）</NativeSelectOption>
          </NativeSelect>
        ) : (
          <Input
            id={literalId}
            aria-label={controlLabel}
            inputMode={type === 'int' ? 'numeric' : undefined}
            value={value.literal}
            onChange={(event) => onChange({ ...value, literal: event.target.value })}
            autoComplete="off"
          />
        )}
        <FieldError>{error}</FieldError>
      </Field>
    )
  }
  return (
    <Field data-invalid={error ? true : undefined}>
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className="grid gap-2 sm:grid-cols-[8rem_1fr]">
        <NativeSelect
          id={sourceId}
          aria-label={`${controlLabel}取值方式`}
          size="sm"
          value={value.source}
          onChange={(event) =>
            onChange({
              ...value,
              source: event.target.value as EditorArgValue['source'],
            })
          }
        >
          <NativeSelectOption value="literal">固定值</NativeSelectOption>
          <NativeSelectOption value="row">引用样例字段</NativeSelectOption>
        </NativeSelect>
        {value.source === 'row' ? (
          <NativeSelect
            id={rowId}
            aria-label={`${controlLabel}引用样例字段`}
            size="sm"
            value={value.rowKey}
            onChange={(event) => onChange({ ...value, rowKey: event.target.value })}
          >
            <NativeSelectOption value="">
              {matchingColumns.length > 0 ? '请选择样例字段' : '没有类型匹配的样例字段'}
            </NativeSelectOption>
            {columns.map((column) => (
              <NativeSelectOption
                key={column.key}
                value={column.key}
                disabled={column.type !== type}
              >
                {columnLabel(column.key)}（{column.key}）
              </NativeSelectOption>
            ))}
          </NativeSelect>
        ) : type === 'bool' ? (
          <NativeSelect
            id={literalId}
            aria-label={controlLabel}
            size="sm"
            value={value.literal}
            onChange={(event) => onChange({ ...value, literal: event.target.value })}
          >
            <NativeSelectOption value="">请选择</NativeSelectOption>
            <NativeSelectOption value="true">是（true）</NativeSelectOption>
            <NativeSelectOption value="false">否（false）</NativeSelectOption>
          </NativeSelect>
        ) : (
          <Input
            id={literalId}
            aria-label={controlLabel}
            inputMode={type === 'int' ? 'numeric' : undefined}
            value={value.literal}
            onChange={(event) => onChange({ ...value, literal: event.target.value })}
            autoComplete="off"
          />
        )}
      </div>
      <FieldError>{error}</FieldError>
    </Field>
  )
}

function LocatorFields({
  locator,
  onChange,
  prefix,
  error,
  idPrefix,
  columns,
  locatorPath,
  showErrors,
  issues,
  allowRow = true,
}: {
  locator: EditorLocator
  onChange: (next: EditorLocator) => void
  prefix: string
  error?: string
  idPrefix: string
  columns: EditorColumn[]
  locatorPath: string
  showErrors: boolean
  issues: EditorIssue[]
  allowRow?: boolean
}) {
  const argError = issueAt(issues, locatorPath, showErrors)
  return (
    <div className="flex flex-col gap-3 rounded-md border bg-muted/20 p-3" data-invalid={argError ? true : undefined}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={`${idPrefix}-mode`}>定位方式</FieldLabel>
          <NativeSelect
            id={`${idPrefix}-mode`}
            aria-label={`${prefix}定位方式`}
            value={locator.mode}
            onChange={(event) =>
              onChange({ ...locator, mode: event.target.value as EditorLocator['mode'] })
            }
          >
            <NativeSelectOption value="role">按角色与名称</NativeSelectOption>
            <NativeSelectOption value="testid">按测试标识</NativeSelectOption>
            <NativeSelectOption value="label">按控件标签</NativeSelectOption>
            <NativeSelectOption value="placeholder">按占位符</NativeSelectOption>
          </NativeSelect>
        </Field>
        {locator.mode === 'role' && (
          <Field>
            <FieldLabel htmlFor={`${idPrefix}-role`}>控件角色</FieldLabel>
            <NativeSelect
              id={`${idPrefix}-role`}
              aria-label={`${prefix}控件角色`}
              value={locator.role}
              onChange={(event) => onChange({ ...locator, role: event.target.value })}
            >
              {HOSTED_ROLE_OPTIONS.map((option) => (
                <NativeSelectOption key={option.value} value={option.value}>
                  {option.label}（{option.value}）
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
        )}
        <Field>
          <FieldLabel htmlFor={`${idPrefix}-nth`}>第几个（从 0 开始，可空）</FieldLabel>
          <Input
            id={`${idPrefix}-nth`}
            aria-label={`${prefix}第几个`}
            inputMode="numeric"
            value={locator.nth}
            onChange={(event) => onChange({ ...locator, nth: event.target.value })}
            autoComplete="off"
          />
        </Field>
      </div>
      {locator.mode === 'role' && (
        <ArgField
          label="控件名称"
          controlLabel={`${prefix}控件名称`}
          type="text"
          value={locator.name}
          columns={columns}
          onChange={(next) => onChange({ ...locator, name: next })}
          idPrefix={`${idPrefix}-name`}
          allowRow={allowRow}
        />
      )}
      {locator.mode === 'testid' && (
        <ArgField
          label="测试标识"
          controlLabel={`${prefix}测试标识`}
          type="text"
          value={locator.testid}
          columns={columns}
          onChange={(next) => onChange({ ...locator, testid: next })}
          idPrefix={`${idPrefix}-testid`}
          allowRow={allowRow}
        />
      )}
      {locator.mode === 'label' && (
        <ArgField
          label="控件标签"
          controlLabel={`${prefix}控件标签`}
          type="text"
          value={locator.label}
          columns={columns}
          onChange={(next) => onChange({ ...locator, label: next })}
          idPrefix={`${idPrefix}-label`}
          allowRow={allowRow}
        />
      )}
      {locator.mode === 'placeholder' && (
        <ArgField
          label="占位符"
          controlLabel={`${prefix}占位符`}
          type="text"
          value={locator.placeholder}
          columns={columns}
          onChange={(next) => onChange({ ...locator, placeholder: next })}
          idPrefix={`${idPrefix}-placeholder`}
          allowRow={allowRow}
        />
      )}
      <FieldError>{error}</FieldError>
    </div>
  )
}

function ExternalCheckEditor({
  check,
  index,
  caseIndex,
  caseItem,
  row,
  onChange,
  onRemove,
  issues,
  showErrors,
  idPrefix,
  showTechnical = false,
}: {
  check: EditorCheck
  index: number
  caseIndex: number
  caseItem: EditorCase
  row?: EditorRow
  onChange: (next: EditorCheck) => void
  onRemove: () => void
  issues: EditorIssue[]
  showErrors: boolean
  idPrefix: string
  showTechnical?: boolean
}) {
  const options = caseItem.sources.flatMap((source) =>
    source.fields.map((field) => ({
      value: `facts.${source.name}.${field.name}`,
      label: showTechnical
        ? `${fieldLabel(field.name)}（${source.name}.${field.name}）`
        : fieldLabel(field.name),
      type: field.type,
    })),
  )
  const selected = options.find((option) => option.value === check.actual)
  const expectedType = expectedTypeForCheck(caseItem, check)
  const label = (key: string) => `用例 ${caseIndex + 1} 检查项 ${index + 1} ${key}`
  const implicit = isImplicitWindowProtected(caseItem, check)
  const windowChecked = checkRequiresWindow(caseItem, check)
  const preview = describeCheckPreview(check, caseItem, row)

  function changeActual(value: string) {
    const option = options.find((item) => item.value === value)
    const nextType: ColumnType =
      option?.type === 'int' ? 'int' : option?.type === 'bool' ? 'bool' : 'text'
    onChange({
      ...check,
      actual: value,
      expectedType: nextType,
      expectedLiteral: nextType === 'bool' ? 'true' : nextType === 'int' ? '0' : '',
    })
  }

  function changeOp(value: EditorCheck['op']) {
    if (value !== 'eq' && check.expectedType !== 'int') {
      onChange({
        ...check,
        op: value,
        expectedType: 'int',
        expectedLiteral: '0',
        expectedSource: 'literal',
      })
      return
    }
    onChange({ ...check, op: value })
  }

  return (
    <div className="flex flex-col gap-3 rounded-lg border p-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid flex-1 gap-3 sm:grid-cols-2">
          <Field data-invalid={issueAt(issues, `${idPrefix}.actual`, showErrors) ? true : undefined}>
            <FieldLabel htmlFor={`${idPrefix}-actual`}>读取哪个值</FieldLabel>
            <NativeSelect
              id={`${idPrefix}-actual`}
              aria-label={label('读取值')}
              value={check.actual}
              onChange={(event) => changeActual(event.target.value)}
            >
              {check.actual && !selected && (
                <NativeSelectOption value={check.actual}>
                  {check.actual}（来源中不存在）
                </NativeSelectOption>
              )}
              <NativeSelectOption value="">请选择外部来源字段</NativeSelectOption>
              {options.map((option) => (
                <NativeSelectOption key={option.value} value={option.value}>
                  {option.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel htmlFor={`${idPrefix}-op`}>判断方式</FieldLabel>
            <NativeSelect
              id={`${idPrefix}-op`}
              aria-label={label('判断方式')}
              value={check.op}
              onChange={(event) => changeOp(event.target.value as EditorCheck['op'])}
            >
              <NativeSelectOption value="eq">等于</NativeSelectOption>
              <NativeSelectOption value="gte">至少</NativeSelectOption>
              <NativeSelectOption value="lte">至多</NativeSelectOption>
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel htmlFor={`${idPrefix}-expected-source`}>预期来源</FieldLabel>
            <NativeSelect
              id={`${idPrefix}-expected-source`}
              aria-label={label('预期来源')}
              value={check.expectedSource}
              onChange={(event) =>
                onChange({
                  ...check,
                  expectedSource: event.target.value as EditorCheck['expectedSource'],
                })
              }
            >
              <NativeSelectOption value="literal">固定值</NativeSelectOption>
              <NativeSelectOption value="row">引用样例字段</NativeSelectOption>
            </NativeSelect>
          </Field>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={label('删除')}
          onClick={onRemove}
        >
          <Trash2Icon />
          删除检查项 {index + 1}
        </Button>
      </div>
      <FieldError>{issueAt(issues, `${idPrefix}.id`, showErrors)}</FieldError>
      <FieldError>{issueAt(issues, `${idPrefix}.actual`, showErrors)}</FieldError>
      {check.expectedSource === 'row' ? (
        <Field data-invalid={issueAt(issues, `${idPrefix}.expected`, showErrors) ? true : undefined}>
          <FieldLabel htmlFor={`${idPrefix}-expected-row`}>引用样例字段</FieldLabel>
          <NativeSelect
            id={`${idPrefix}-expected-row`}
            aria-label={label('引用样例字段')}
            value={check.expectedRowKey}
            onChange={(event) => onChange({ ...check, expectedRowKey: event.target.value })}
          >
            <NativeSelectOption value="">请选择样例字段</NativeSelectOption>
            {caseItem.columns.map((column) => (
              <NativeSelectOption
                key={column.key}
                value={column.key}
                disabled={check.op !== 'eq' && column.type !== 'int'}
              >
                {columnLabel(column.key)}（{column.key}）
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      ) : (
        <Field data-invalid={issueAt(issues, `${idPrefix}.expected`, showErrors) ? true : undefined}>
          <FieldLabel htmlFor={`${idPrefix}-expected-literal`}>预期值</FieldLabel>
          {expectedType === 'bool' ? (
            <NativeSelect
              id={`${idPrefix}-expected-literal`}
              aria-label={label('预期值')}
              value={check.expectedLiteral}
              onChange={(event) => onChange({ ...check, expectedLiteral: event.target.value })}
              className="w-fit"
            >
              <NativeSelectOption value="">请选择</NativeSelectOption>
              <NativeSelectOption value="true">是（true）</NativeSelectOption>
              <NativeSelectOption value="false">否（false）</NativeSelectOption>
            </NativeSelect>
          ) : (
            <Input
              id={`${idPrefix}-expected-literal`}
              aria-label={label('预期值')}
              inputMode={expectedType === 'int' ? 'numeric' : undefined}
              value={check.expectedLiteral}
              onChange={(event) => onChange({ ...check, expectedLiteral: event.target.value })}
              autoComplete="off"
            />
          )}
        </Field>
      )}
      <FieldError>{issueAt(issues, `${idPrefix}.expected`, showErrors)}</FieldError>
      <div className="flex flex-col gap-1">
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            aria-label={label('失败时阻断发布检查')}
            checked={check.block}
            onCheckedChange={(checked) => onChange({ ...check, block: checked === true })}
          />
          关键项：失败时阻断发布检查
        </label>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            aria-label={label('依赖完整观察窗口')}
            checked={windowChecked}
            disabled={implicit}
            onCheckedChange={(checked) =>
              onChange({
                ...check,
                dependsOnWindow: checked === true ? true : false,
                implicitWindow: undefined,
              })
            }
          />
          依赖完整观察窗口
        </label>
        {implicit && (
          <span className="text-xs text-muted-foreground">
            此规则沿用旧版助手隐式观察窗口保护；修改规则后会显式保留“依赖完整观察窗口”。
          </span>
        )}
        <span className="text-xs text-muted-foreground">
          不勾选时仍计为失败，只是不阻断发布检查；评分项单独统计。
        </span>
      </div>
      {preview && <p className="text-xs text-muted-foreground">{preview}</p>}
      {showTechnical && (
        <p className="font-mono text-xs text-muted-foreground">
          技术路径：{check.actual || '（未选择）'}
        </p>
      )}
    </div>
  )
}

function StepEditor({
  step,
  index,
  caseIndex,
  caseItem,
  onChange,
  onRemove,
  issues,
  showErrors,
  idPrefix,
  discoveryMode = false,
  allowedOps,
}: {
  step: EditorStep
  index: number
  caseIndex: number
  caseItem: EditorCase
  onChange: (next: EditorStep) => void
  onRemove: () => void
  issues: EditorIssue[]
  showErrors: boolean
  idPrefix: string
  discoveryMode?: boolean
  allowedOps?: string[]
}) {
  const op = getOp(step.uses)
  const basePath = idPrefix
  const stepPrefix = `用例 ${caseIndex + 1} 第 ${index + 1} 步`
  const labelFor = (key: string) => `${stepPrefix}${key}`
  const stepOps = OPS.filter((item) => !allowedOps || allowedOps.includes(item.uses))
  const hasCurrentOp = stepOps.some((item) => item.uses === step.uses)

  function changeOp(uses: string) {
    const next = newEditorStep(uses)
    onChange({
      ...next,
      id: step.id,
      timeoutMs: String(getOp(uses)?.defaultTimeoutMs ?? 15000),
      when: step.when,
    })
  }

  return (
    <div className="flex flex-col gap-3 rounded-lg border p-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-wrap items-end gap-3">
          <Field data-invalid={issueAt(issues, `${basePath}.uses`, showErrors) ? true : undefined}>
            <FieldLabel htmlFor={`${basePath}-uses`}>动作</FieldLabel>
            <NativeSelect
              id={`${basePath}-uses`}
              aria-label={labelFor('动作')}
              value={step.uses}
              onChange={(event) => changeOp(event.target.value)}
            >
              {!hasCurrentOp && step.uses !== '' && (
                <NativeSelectOption value={step.uses}>
                  {step.uses}（不支持）
                </NativeSelectOption>
              )}
              {step.uses === '' && <NativeSelectOption value="">请选择动作</NativeSelectOption>}
              {stepOps.map((item) => (
                <NativeSelectOption key={item.uses} value={item.uses}>
                  {item.label}（{item.uses}）
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
          {!discoveryMode && (
            <Field data-invalid={issueAt(issues, `${basePath}.timeout`, showErrors) ? true : undefined}>
              <FieldLabel htmlFor={`${basePath}-timeout`}>超时（毫秒）</FieldLabel>
              <Input
                id={`${basePath}-timeout`}
                aria-label={labelFor('超时（毫秒）')}
                inputMode="numeric"
                value={step.timeoutMs}
                onChange={(event) => onChange({ ...step, timeoutMs: event.target.value })}
                autoComplete="off"
                className="w-32"
              />
            </Field>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`删除用例 ${caseIndex + 1} 第 ${index + 1} 步`}
          onClick={onRemove}
        >
          <Trash2Icon />
          删除步骤 {index + 1}
        </Button>
      </div>
      <div className="flex flex-col gap-2">
        <FieldError>{issueAt(issues, `${basePath}.id`, showErrors)}</FieldError>
        <FieldError>{issueAt(issues, `${basePath}.uses`, showErrors)}</FieldError>
        <FieldError>{issueAt(issues, `${basePath}.timeout`, showErrors)}</FieldError>
      </div>
      {op?.editor === 'args' && (
        <div className="grid gap-3 sm:grid-cols-2">
          {op.args.map((argDef) => (
            <ArgField
              key={argDef.name}
              label={argDef.label}
              controlLabel={labelFor(argDef.label)}
              type={argDef.type}
              value={step.args[argDef.name] ?? emptyArg()}
              columns={caseItem.columns}
              onChange={(next) =>
                onChange({ ...step, args: { ...step.args, [argDef.name]: next } })
              }
              error={issueAt(issues, `${basePath}.args.${argDef.name}`, showErrors)}
              idPrefix={`${basePath}-arg-${argDef.name}`}
              allowRow={!discoveryMode}
            />
          ))}
        </div>
      )}
      {op?.editor === 'wait' && (
        <Field>
          <FieldLabel htmlFor={`${basePath}-wait-mode`}>等待方式</FieldLabel>
          <NativeSelect
            id={`${basePath}-wait-mode`}
            aria-label={labelFor('等待方式')}
            value={step.waitMode}
            onChange={(event) =>
              onChange({ ...step, waitMode: event.target.value as EditorStep['waitMode'] })
            }
            className="w-fit"
          >
            <NativeSelectOption value="target">等待目标控件</NativeSelectOption>
            <NativeSelectOption value="path">等待站内路径</NativeSelectOption>
          </NativeSelect>
        </Field>
      )}
      {op &&
        op.editor !== 'args' &&
        !(op.editor === 'wait' && step.waitMode === 'path') && (
          <LocatorFields
            locator={step.locator}
            onChange={(next) => onChange({ ...step, locator: next })}
            prefix={stepPrefix}
            error={issueAt(issues, `${basePath}.locator`, showErrors)}
            idPrefix={`${basePath}-locator`}
            columns={caseItem.columns}
            locatorPath={`${basePath}.locator`}
            showErrors={showErrors}
            issues={issues}
            allowRow={!discoveryMode}
          />
        )}
      {op?.editor === 'wait' && step.waitMode === 'path' && (
        <ArgField
          label="站内路径"
          controlLabel={labelFor('站内路径')}
          type="text"
          value={step.args.path ?? emptyArg()}
          columns={caseItem.columns}
          onChange={(next) => onChange({ ...step, args: { ...step.args, path: next } })}
          error={issueAt(issues, `${basePath}.args.path`, showErrors)}
          idPrefix={`${basePath}-path`}
          allowRow={!discoveryMode}
        />
      )}
      {op?.editor === 'fill' && (
        <ArgField
          label="填写值"
          controlLabel={labelFor('填写值')}
          type="text"
          value={step.value}
          columns={caseItem.columns}
          onChange={(next) => onChange({ ...step, value: next })}
          error={issueAt(issues, `${basePath}.value`, showErrors)}
          idPrefix={`${basePath}-value`}
        />
      )}
      {op?.editor === 'select' && (
        <div className="flex flex-col gap-3">
          <Field>
            <FieldLabel htmlFor={`${basePath}-option-type`}>选项匹配方式</FieldLabel>
            <NativeSelect
              id={`${basePath}-option-type`}
              aria-label={labelFor('选项匹配方式')}
              value={step.optionType}
              onChange={(event) =>
                onChange({ ...step, optionType: event.target.value as EditorStep['optionType'] })
              }
              className="w-fit"
            >
              <NativeSelectOption value="value">按选项值</NativeSelectOption>
              <NativeSelectOption value="label">按选项文字</NativeSelectOption>
            </NativeSelect>
          </Field>
          <ArgField
            label={step.optionType === 'label' ? '选项文字' : '选项值'}
            controlLabel={labelFor(step.optionType === 'label' ? '选项文字' : '选项值')}
            type="text"
            value={step.value}
            columns={caseItem.columns}
            onChange={(next) => onChange({ ...step, value: next })}
            error={issueAt(issues, `${basePath}.value`, showErrors)}
            idPrefix={`${basePath}-option`}
          />
        </div>
      )}
      {op?.editor === 'check' && (
        <ArgField
          label="勾选状态"
          controlLabel={labelFor('勾选状态')}
          type="bool"
          value={step.checked}
          columns={caseItem.columns}
          onChange={(next) => onChange({ ...step, checked: next })}
          error={issueAt(issues, `${basePath}.checked`, showErrors)}
          idPrefix={`${basePath}-checked`}
        />
      )}
      <p className="text-xs text-muted-foreground">
        可用于检查项的读取值：
        {(op?.outputs ?? []).map((output) => (
          <span key={output.name} className="mr-2 font-mono">
            facts.{step.id || '（步骤 ID）'}.{output.name}（{output.label}）
          </span>
        ))}
      </p>
    </div>
  )
}

function CheckEditor({
  check,
  index,
  caseIndex,
  caseItem,
  onChange,
  onRemove,
  issues,
  showErrors,
  idPrefix,
  browserReadChecksOnly = false,
  showWindowOption = true,
}: {
  check: EditorCheck
  index: number
  caseIndex: number
  caseItem: EditorCase
  onChange: (next: EditorCheck) => void
  onRemove: () => void
  issues: EditorIssue[]
  showErrors: boolean
  idPrefix: string
  browserReadChecksOnly?: boolean
  showWindowOption?: boolean
}) {
  const options: { value: string; label: string; type: ColumnType | 'scalar' | 'json' }[] = []
  for (const step of caseItem.steps) {
    const op = getOp(step.uses)
    for (const output of op?.outputs ?? []) {
      if (browserReadChecksOnly && (step.uses !== 'browser.read@1' || output.name !== 'text')) {
        continue
      }
      options.push({
        value: `facts.${step.id}.${output.name}`,
        label: `${step.id || '（步骤 ID）'} · ${output.label}`,
        type: output.type,
      })
    }
  }
  const selectedOption = options.find((option) => option.value === check.actual)
  const label = (key: string) => `用例 ${caseIndex + 1} 检查项 ${index + 1} ${key}`
  const rowColumns = caseItem.columns.filter(
    (column) => column.type === check.expectedType || check.op !== 'eq',
  )

  function changeActual(value: string) {
    const option = options.find((item) => item.value === value)
    const nextType: ColumnType =
      option?.type === 'bool' ? 'bool' : option?.type === 'int' ? 'int' : check.op === 'eq' ? 'text' : 'int'
    onChange({
      ...check,
      actual: value,
      expectedType: nextType,
      expectedLiteral: nextType === 'bool' ? 'true' : nextType === 'int' ? '0' : '',
    })
  }

  function changeOp(value: EditorCheck['op']) {
    if (browserReadChecksOnly && value !== 'eq') return
    if (value !== 'eq' && check.expectedType !== 'int') {
      onChange({
        ...check,
        op: value,
        expectedType: 'int' as const,
        expectedLiteral: '0',
        expectedSource: 'literal' as const,
      })
      return
    }
    onChange({ ...check, op: value })
  }

  return (
    <div className="flex flex-col gap-3 rounded-lg border p-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid flex-1 gap-3 sm:grid-cols-2">
          <Field data-invalid={issueAt(issues, `${idPrefix}.actual`, showErrors) ? true : undefined}>
            <FieldLabel htmlFor={`${idPrefix}-actual`}>读取步骤输出</FieldLabel>
            <NativeSelect
              id={`${idPrefix}-actual`}
              aria-label={label('读取值')}
              value={check.actual}
              onChange={(event) => changeActual(event.target.value)}
            >
              {check.actual && !selectedOption && (
                <NativeSelectOption value={check.actual}>
                  {check.actual}（步骤中不存在）
                </NativeSelectOption>
              )}
              <NativeSelectOption value="">请选择步骤输出</NativeSelectOption>
              {options.map((option) => (
                <NativeSelectOption key={option.value} value={option.value}>
                  {option.label}（{option.value}）
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel htmlFor={`${idPrefix}-op`}>判断方式</FieldLabel>
            <NativeSelect
              id={`${idPrefix}-op`}
              aria-label={label('判断方式')}
              value={check.op}
              onChange={(event) => changeOp(event.target.value as EditorCheck['op'])}
            >
              {browserReadChecksOnly && check.op !== 'eq' && (
                <NativeSelectOption value={check.op}>{check.op}（不支持）</NativeSelectOption>
              )}
              <NativeSelectOption value="eq">等于</NativeSelectOption>
              {!browserReadChecksOnly && (
                <>
                  <NativeSelectOption value="gte">至少</NativeSelectOption>
                  <NativeSelectOption value="lte">至多</NativeSelectOption>
                </>
              )}
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel htmlFor={`${idPrefix}-expected-source`}>预期来源</FieldLabel>
            <NativeSelect
              id={`${idPrefix}-expected-source`}
              aria-label={label('预期来源')}
              value={check.expectedSource}
              onChange={(event) =>
                onChange({
                  ...check,
                  expectedSource: event.target.value as EditorCheck['expectedSource'],
                })
              }
            >
              <NativeSelectOption value="literal">固定值</NativeSelectOption>
              {check.op === 'eq' && (
                <NativeSelectOption value="row">引用样例字段</NativeSelectOption>
              )}
            </NativeSelect>
          </Field>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`删除用例 ${caseIndex + 1} 检查项 ${index + 1}`}
          onClick={onRemove}
        >
          <Trash2Icon />
          删除检查项 {index + 1}
        </Button>
      </div>
      <FieldError>{issueAt(issues, `${idPrefix}.id`, showErrors)}</FieldError>
      <FieldError>{issueAt(issues, `${idPrefix}.actual`, showErrors)}</FieldError>
      {check.expectedSource === 'row' ? (
        <Field data-invalid={issueAt(issues, `${idPrefix}.expected`, showErrors) ? true : undefined}>
          <FieldLabel htmlFor={`${idPrefix}-expected-row`}>引用样例字段</FieldLabel>
          <NativeSelect
            id={`${idPrefix}-expected-row`}
            aria-label={label('引用样例字段')}
            value={check.expectedRowKey}
            onChange={(event) => onChange({ ...check, expectedRowKey: event.target.value })}
          >
            <NativeSelectOption value="">请选择样例字段</NativeSelectOption>
            {rowColumns.map((column) => (
              <NativeSelectOption
                key={column.key}
                value={column.key}
                disabled={check.op !== 'eq' && column.type !== 'int'}
              >
                {columnLabel(column.key)}（{column.key}）
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      ) : (
        <Field data-invalid={issueAt(issues, `${idPrefix}.expected`, showErrors) ? true : undefined}>
          <FieldLabel htmlFor={`${idPrefix}-expected-literal`}>预期值</FieldLabel>
          {check.expectedType === 'bool' ? (
            <NativeSelect
              id={`${idPrefix}-expected-literal`}
              aria-label={label('预期值')}
              value={check.expectedLiteral}
              onChange={(event) => onChange({ ...check, expectedLiteral: event.target.value })}
              className="w-fit"
            >
              <NativeSelectOption value="">请选择</NativeSelectOption>
              <NativeSelectOption value="true">是（true）</NativeSelectOption>
              <NativeSelectOption value="false">否（false）</NativeSelectOption>
            </NativeSelect>
          ) : (
            <Input
              id={`${idPrefix}-expected-literal`}
              aria-label={label('预期值')}
              inputMode={check.expectedType === 'int' ? 'numeric' : undefined}
              value={check.expectedLiteral}
              onChange={(event) => onChange({ ...check, expectedLiteral: event.target.value })}
              autoComplete="off"
            />
          )}
        </Field>
      )}
      <FieldError>{issueAt(issues, `${idPrefix}.expected`, showErrors)}</FieldError>
      <div className="flex flex-col gap-1">
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            aria-label={label('失败时阻断发布检查')}
            checked={check.block}
            onCheckedChange={(checked) => onChange({ ...check, block: checked === true })}
          />
          失败时阻断发布检查
        </label>
        {showWindowOption && (
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              aria-label={label('依赖完整观察窗口')}
              checked={check.dependsOnWindow === true}
              onCheckedChange={(checked) =>
                onChange({ ...check, dependsOnWindow: checked === true ? true : undefined })
              }
            />
            依赖完整观察窗口
          </label>
        )}
        <span className="text-xs text-muted-foreground">
          不勾选时仍计为失败，只是不阻断发布检查；评分项单独统计。
        </span>
      </div>
    </div>
  )
}

function CaseEditor({
  caseItem,
  caseIndex,
  onChange,
  onRemove,
  canRemove,
  issues,
  showErrors,
  idPrefix,
  discoveryMode = false,
}: {
  caseItem: EditorCase
  caseIndex: number
  onChange: (next: EditorCase) => void
  onRemove: () => void
  canRemove: boolean
  issues: EditorIssue[]
  showErrors: boolean
  idPrefix: string
  discoveryMode?: boolean
}) {
  const casePath = `cases.${caseIndex}`

  function setColumns(nextColumns: EditorColumn[], nextRows = caseItem.rows) {
    onChange({ ...caseItem, columns: nextColumns, rows: nextRows })
  }

  function addColumn() {
    const key = nextId(
      'field',
      caseItem.columns.map((column) => column.key),
    )
    const columns = [...caseItem.columns, { key, type: 'text' as const }]
    const rows = caseItem.rows.map((row) => ({
      ...row,
      values: { ...row.values, [key]: '' },
    }))
    setColumns(columns, rows)
  }

  function removeColumn(index: number) {
    const column = caseItem.columns[index]
    const columns = caseItem.columns.filter((_, i) => i !== index)
    const rows = caseItem.rows.map((row) => {
      const values = { ...row.values }
      delete values[column.key]
      return { ...row, values }
    })
    setColumns(columns, rows)
  }

  function changeColumn(index: number, next: EditorColumn) {
    let updated = renameColumnInCase(caseItem, index, next.key)
    if (updated.columns[index]?.type !== next.type) {
      updated = {
        ...updated,
        columns: updated.columns.map((column, i) =>
          i === index ? { ...column, type: next.type } : column,
        ),
      }
    }
    onChange(updated)
  }

  function updateRow(index: number, patch: { values?: Record<string, string> }) {
    onChange({
      ...caseItem,
      rows: caseItem.rows.map((row, i) =>
        i === index ? { ...row, values: patch.values ?? row.values } : row,
      ),
    })
  }

  function updateStep(index: number, next: EditorStep) {
    onChange({ ...caseItem, steps: caseItem.steps.map((step, i) => (i === index ? next : step)) })
  }

  function addStep() {
    const step = newEditorStep()
    step.id = nextId(
      'step',
      caseItem.steps.map((item) => item.id),
    )
    onChange({ ...caseItem, steps: [...caseItem.steps, step] })
  }

  function updateCheck(index: number, next: EditorCheck) {
    onChange({
      ...caseItem,
      checks: caseItem.checks.map((check, i) => (i === index ? next : check)),
    })
  }

  function addCheck() {
    const id = nextId(
      'check',
      caseItem.checks.map((item) => item.id),
    )
    const readStep = caseItem.steps.find((step) => step.uses === 'browser.read@1')
    const check =
      discoveryMode && !caseIsExternal(caseItem)
        ? newEditorCheck('browser.read@1', readStep?.id ?? '', id)
        : newCheckForCase(caseItem, id)
    onChange({ ...caseItem, checks: [...caseItem.checks, check] })
  }

  function updateSource(index: number, next: EditorSource) {
    onChange({
      ...caseItem,
      sources: caseItem.sources.map((source, i) => (i === index ? next : source)),
    })
  }

  function addSource() {
    onChange({ ...caseItem, sources: [...caseItem.sources, newExternalSource(caseItem.sources)] })
  }

  function removeSource(index: number) {
    onChange({ ...caseItem, sources: caseItem.sources.filter((_, i) => i !== index) })
  }

  function updateField(
    sourceIndex: number,
    fieldIndex: number,
    next: EditorSourceField,
  ) {
    const source = caseItem.sources[sourceIndex]
    if (!source) return
    updateSource(sourceIndex, {
      ...source,
      fields: source.fields.map((field, i) => (i === fieldIndex ? next : field)),
    })
  }

  function addField(sourceIndex: number) {
    const source = caseItem.sources[sourceIndex]
    if (!source) return
    updateSource(sourceIndex, { ...source, fields: [...source.fields, newExternalField(source)] })
  }

  function removeField(sourceIndex: number, fieldIndex: number) {
    const source = caseItem.sources[sourceIndex]
    if (!source) return
    updateSource(sourceIndex, {
      ...source,
      fields: source.fields.filter((_, i) => i !== fieldIndex),
    })
  }

  return (
    <div className="flex flex-col gap-5 rounded-xl border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-medium">用例 {caseIndex + 1}</h3>
          {canRemove && (
            <Button type="button" variant="ghost" size="sm" onClick={onRemove}>
              <Trash2Icon />
              删除用例 {caseIndex + 1}
            </Button>
          )}
        </div>
        <Badge variant="outline">用例定义</Badge>
      </div>

      <FieldGroup className="grid gap-4 sm:grid-cols-2">
        <Field
          className="sm:col-span-2"
          data-invalid={issueAt(issues, `${casePath}.name`, showErrors) ? true : undefined}
        >
          <FieldLabel htmlFor={`${idPrefix}-case-${caseIndex}-name`}>用例名称</FieldLabel>
          <Input
            id={`${idPrefix}-case-${caseIndex}-name`}
            aria-label={`用例 ${caseIndex + 1} 名称`}
            value={caseItem.name}
            aria-invalid={issueAt(issues, `${casePath}.name`, showErrors) ? true : undefined}
            onChange={(event) => onChange({ ...caseItem, name: event.target.value })}
            autoComplete="off"
          />
          <FieldError>{issueAt(issues, `${casePath}.name`, showErrors)}</FieldError>
        </Field>
      </FieldGroup>

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h4 className="text-sm font-medium">输入列与样例</h4>
            <p className="text-xs text-muted-foreground">
              每个样例是一组输入。步骤和检查项可以通过“引用样例字段”读取对应列的值。
            </p>
          </div>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`为用例 ${caseIndex + 1} 添加列`}
              onClick={addColumn}
            >
              <PlusIcon />
              添加列
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`为用例 ${caseIndex + 1} 添加样例`}
              onClick={() => onChange({ ...caseItem, rows: [...caseItem.rows, newEditorRow(caseItem)] })}
            >
              <PlusIcon />
              添加样例
            </Button>
          </div>
        </div>
        <FieldError>{issueAt(issues, `${casePath}.rows`, showErrors)}</FieldError>
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="bg-muted/40">
              <tr>
                <th className="min-w-24 px-2 py-2 text-left align-bottom text-xs font-medium">
                  样例编号
                </th>
                {caseItem.columns.map((column, columnIndex) => (
                  <th
                    key={columnIndex}
                    className="min-w-44 px-2 py-2 text-left align-bottom"
                    data-invalid={
                      issueAt(issues, `${casePath}.columns.${columnIndex}`, showErrors)
                        ? true
                        : undefined
                    }
                  >
                    <div className="flex items-end gap-1">
                      <div className="flex flex-1 flex-col gap-1">
                        <Input
                          aria-label={`用例 ${caseIndex + 1} 列 ${columnIndex + 1} 字段名`}
                          value={column.key}
                          onChange={(event) =>
                            changeColumn(columnIndex, { ...column, key: event.target.value })
                          }
                          autoComplete="off"
                          className="h-7 font-mono text-xs"
                        />
                        <NativeSelect
                          aria-label={`用例 ${caseIndex + 1} 列 ${columnIndex + 1} 类型`}
                          size="sm"
                          value={column.type}
                          onChange={(event) =>
                            changeColumn(columnIndex, {
                              ...column,
                              type: event.target.value as ColumnType,
                            })
                          }
                        >
                          {COLUMN_TYPE_OPTIONS.map((option) => (
                            <NativeSelectOption key={option.value} value={option.value}>
                              {option.label}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                        <span className="text-[11px] font-normal text-muted-foreground">
                          显示为：{columnLabel(column.key)}
                        </span>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        aria-label={`删除用例 ${caseIndex + 1} 列 ${columnIndex + 1}`}
                        onClick={() => removeColumn(columnIndex)}
                      >
                        <Trash2Icon />
                      </Button>
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {caseItem.rows.map((row, rowIndex) => (
                <tr key={rowIndex} className="border-t">
                  <td
                    className="px-2 py-2 align-middle"
                    data-invalid={
                      issueAt(issues, `${casePath}.rows.${rowIndex}.id`, showErrors)
                        ? true
                        : undefined
                    }
                  >
                    <span className="font-mono text-xs text-muted-foreground">{row.id}</span>
                    {issueAt(issues, `${casePath}.rows.${rowIndex}.id`, showErrors) && (
                      <p className="mt-1 text-xs text-destructive">
                        {issueAt(issues, `${casePath}.rows.${rowIndex}.id`, showErrors)}
                      </p>
                    )}
                  </td>
                  {caseItem.columns.map((column) => {
                    const cellPath = `${casePath}.rows.${rowIndex}.values.${column.key}`
                    const cellError = issueAt(issues, cellPath, showErrors)
                    const cellLabel = `用例 ${caseIndex + 1} 第 ${rowIndex + 1} 个样例 ${columnLabel(column.key)}`
                    return (
                      <td
                        key={column.key}
                        className="px-2 py-2"
                        data-invalid={cellError ? true : undefined}
                      >
                        {column.type === 'bool' ? (
                          <NativeSelect
                            aria-label={cellLabel}
                            size="sm"
                            value={row.values[column.key] ?? ''}
                            onChange={(event) =>
                              updateRow(rowIndex, {
                                values: { ...row.values, [column.key]: event.target.value },
                              })
                            }
                            aria-invalid={cellError ? true : undefined}
                          >
                            <NativeSelectOption value="">请选择</NativeSelectOption>
                            <NativeSelectOption value="true">是</NativeSelectOption>
                            <NativeSelectOption value="false">否</NativeSelectOption>
                          </NativeSelect>
                        ) : (
                          <Input
                            aria-label={cellLabel}
                            inputMode={column.type === 'int' ? 'numeric' : undefined}
                            value={row.values[column.key] ?? ''}
                            onChange={(event) =>
                              updateRow(rowIndex, {
                                values: { ...row.values, [column.key]: event.target.value },
                              })
                            }
                            autoComplete="off"
                            className="h-8"
                            aria-invalid={cellError ? true : undefined}
                          />
                        )}
                        {cellError && (
                          <p className="mt-1 text-xs text-destructive">{cellError}</p>
                        )}
                      </td>
                    )
                  })}
                  <td className="px-2 py-2 text-right">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`删除用例 ${caseIndex + 1} 第 ${rowIndex + 1} 个样例`}
                      onClick={() =>
                        onChange({
                          ...caseItem,
                          rows: caseItem.rows.filter((_, i) => i !== rowIndex),
                        })
                      }
                    >
                      <Trash2Icon />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {(caseItem.mode === 'external' || caseItem.sources.length > 0) && (
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h4 className="text-sm font-medium">外部事实来源</h4>
              <p className="text-xs text-muted-foreground">
                声明取证来源与字段；检查项会按“来源.字段”读取对应事实。字段名是保存用的技术标识。
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`为用例 ${caseIndex + 1} 添加来源`}
              onClick={addSource}
            >
              <PlusIcon />
              添加来源
            </Button>
          </div>
          <FieldError>{issueAt(issues, `${casePath}.sources`, showErrors)}</FieldError>
          {caseItem.sources.length === 0 && (
            <p className="text-xs text-muted-foreground">还没有外部事实来源。</p>
          )}
          {caseItem.sources.map((source, sourceIndex) => (
            <div
              key={sourceIndex}
              className="flex flex-col gap-3 rounded-md border bg-muted/20 p-3"
              data-invalid={
                issueAt(issues, `${casePath}.sources.${sourceIndex}`, showErrors) ? true : undefined
              }
            >
              <div className="flex flex-wrap items-end gap-3">
                <Field
                  data-invalid={
                    issueAt(issues, `${casePath}.sources.${sourceIndex}`, showErrors)
                      ? true
                      : undefined
                  }
                >
                  <FieldLabel htmlFor={`${casePath}-source-${sourceIndex}`}>来源名</FieldLabel>
                  <Input
                    id={`${casePath}-source-${sourceIndex}`}
                    aria-label={`用例 ${caseIndex + 1} 来源 ${sourceIndex + 1} 名称`}
                    value={source.name}
                    onChange={(event) =>
                      updateSource(sourceIndex, { ...source, name: event.target.value })
                    }
                    autoComplete="off"
                    className="h-8 w-48 font-mono text-xs"
                  />
                </Field>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={`为用例 ${caseIndex + 1} 来源 ${sourceIndex + 1} 添加字段`}
                  onClick={() => addField(sourceIndex)}
                >
                  <PlusIcon />
                  添加字段
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`删除用例 ${caseIndex + 1} 来源 ${sourceIndex + 1}`}
                  onClick={() => removeSource(sourceIndex)}
                >
                  <Trash2Icon />
                  删除来源
                </Button>
              </div>
              <FieldError>
                {issueAt(issues, `${casePath}.sources.${sourceIndex}`, showErrors)}
              </FieldError>
              <div className="overflow-x-auto rounded-md border bg-background">
                <table className="w-full text-sm">
                  <thead className="bg-muted/40">
                    <tr className="text-left text-xs font-medium">
                      <th className="px-2 py-2">字段名</th>
                      <th className="px-2 py-2">类型</th>
                      <th className="px-2 py-2">显示为</th>
                      <th className="px-2 py-2" />
                    </tr>
                  </thead>
                  <tbody>
                    {source.fields.map((field, fieldIndex) => (
                      <tr key={fieldIndex} className="border-t">
                        <td className="px-2 py-2">
                          <Input
                            aria-label={`用例 ${caseIndex + 1} 来源 ${sourceIndex + 1} 字段 ${fieldIndex + 1} 名称`}
                            value={field.name}
                            onChange={(event) =>
                              updateField(sourceIndex, fieldIndex, {
                                ...field,
                                name: event.target.value,
                              })
                            }
                            autoComplete="off"
                            className="h-7 font-mono text-xs"
                          />
                        </td>
                        <td className="px-2 py-2">
                          <NativeSelect
                            aria-label={`用例 ${caseIndex + 1} 来源 ${sourceIndex + 1} 字段 ${fieldIndex + 1} 类型`}
                            size="sm"
                            value={field.type}
                            onChange={(event) =>
                              updateField(sourceIndex, fieldIndex, {
                                ...field,
                                type: event.target.value,
                              })
                            }
                          >
                            {!FACT_TYPE_OPTIONS.some((option) => option.value === field.type) && (
                              <NativeSelectOption value={field.type}>
                                {field.type || '（未选择）'}
                              </NativeSelectOption>
                            )}
                            {FACT_TYPE_OPTIONS.map((option) => (
                              <NativeSelectOption key={option.value} value={option.value}>
                                {option.label}（{option.value}）
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </td>
                        <td className="px-2 py-2 text-xs text-muted-foreground">
                          {fieldLabel(field.name || '（字段）')}
                          <span className="block font-mono">
                            facts.{source.name || '（来源）'}.{field.name || '（字段）'}
                          </span>
                        </td>
                        <td className="px-2 py-2 text-right">
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            aria-label={`删除用例 ${caseIndex + 1} 来源 ${sourceIndex + 1} 字段 ${fieldIndex + 1}`}
                            onClick={() => removeField(sourceIndex, fieldIndex)}
                          >
                            <Trash2Icon />
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <FieldError>
                {source.fields.map((_, fieldIndex) =>
                  issueAt(issues, `${casePath}.sources.${sourceIndex}.fields.${fieldIndex}`, showErrors),
                )}
              </FieldError>
            </div>
          ))}
        </section>
      )}

      {(caseItem.mode !== 'external' || caseItem.steps.length > 0) && (
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h4 className="text-sm font-medium">执行步骤</h4>
              <p className="text-xs text-muted-foreground">
                按顺序执行；每个步骤的输出会成为检查项可读取的事实。
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`为用例 ${caseIndex + 1} 添加步骤`}
              onClick={addStep}
            >
              <PlusIcon />
              添加步骤
            </Button>
          </div>
          <FieldError>{issueAt(issues, `${casePath}.steps`, showErrors)}</FieldError>
          {caseItem.steps.map((step, stepIndex) => (
            <StepEditor
              key={stepIndex}
              step={step}
              index={stepIndex}
              caseIndex={caseIndex}
              caseItem={caseItem}
              onChange={(next) => updateStep(stepIndex, next)}
              onRemove={() =>
                onChange({
                  ...caseItem,
                  steps: caseItem.steps.filter((_, i) => i !== stepIndex),
                })
              }
              issues={issues}
              showErrors={showErrors}
              idPrefix={`${casePath}.steps.${stepIndex}`}
              discoveryMode={discoveryMode}
              allowedOps={discoveryMode ? DISCOVERY_BROWSER_OPS : undefined}
            />
          ))}
        </section>
      )}

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h4 className="text-sm font-medium">检查项</h4>
            <p className="text-xs text-muted-foreground">
              {caseIsExternal(caseItem)
                ? '读取外部来源字段并与固定值或样例字段比较；不满足时该样例判为失败。'
                : '读取步骤输出并与固定值或样例字段比较；不满足时该样例判为失败。'}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`为用例 ${caseIndex + 1} 添加检查项`}
            onClick={addCheck}
          >
            <PlusIcon />
            添加检查项
          </Button>
        </div>
        <FieldError>{issueAt(issues, `${casePath}.checks`, showErrors)}</FieldError>
        {caseItem.checks.map((check, checkIndex) =>
          caseIsExternal(caseItem) ? (
            <ExternalCheckEditor
              key={checkIndex}
              check={check}
              index={checkIndex}
              caseIndex={caseIndex}
              caseItem={caseItem}
              row={caseItem.rows[0]}
              onChange={(next) => updateCheck(checkIndex, next)}
              onRemove={() =>
                onChange({
                  ...caseItem,
                  checks: caseItem.checks.filter((_, i) => i !== checkIndex),
                })
              }
              issues={issues}
              showErrors={showErrors}
              idPrefix={`${casePath}.checks.${checkIndex}`}
              showTechnical
            />
          ) : (
            <CheckEditor
              key={checkIndex}
              check={check}
              index={checkIndex}
              caseIndex={caseIndex}
              caseItem={caseItem}
              onChange={(next) => updateCheck(checkIndex, next)}
              onRemove={() =>
                onChange({
                  ...caseItem,
                  checks: caseItem.checks.filter((_, i) => i !== checkIndex),
                })
              }
              issues={issues}
              showErrors={showErrors}
              idPrefix={`${casePath}.checks.${checkIndex}`}
              browserReadChecksOnly={discoveryMode}
              showWindowOption={!discoveryMode}
            />
          ),
        )}
      </section>

    </div>
  )
}

function formatIssue(issue: EditorIssue): string {
  const values = issue.path.match(/\.rows\.\d+\.values\.(.+)$/)
  if (values) return `${columnLabel(values[1])}：${issue.message}`
  return issue.message
}

function IssueGaps({
  issues,
  onFix,
}: {
  issues: EditorIssue[]
  onFix: (issue: EditorIssue) => void
}) {
  return (
    <ul className="flex flex-col gap-1 text-xs text-destructive">
      {issues.map((issue, index) => (
        <li key={`${issue.path}-${index}`} className="flex flex-wrap items-center gap-2">
          <span>{formatIssue(issue)}</span>
          <button
            type="button"
            className="underline underline-offset-2"
            onClick={() => onFix(issue)}
          >
            去修正
          </button>
        </li>
      ))}
    </ul>
  )
}

export function SuiteReadableView({ state }: { state: SuiteEditorState }) {
  return (
    <div className="flex flex-col gap-4 text-sm">
      <div>
        <p className="font-medium">{state.name}</p>
        {state.goal && <p className="text-xs text-muted-foreground">{state.goal}</p>}
      </div>
      {state.cases.map((caseItem, caseIndex) => (
        <div key={caseItem.id} className="flex flex-col gap-2 rounded-md border p-3">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium">用例 {caseIndex + 1}：{caseItem.name}</h3>
            <span className="font-mono text-xs text-muted-foreground">{caseItem.id}</span>
            <Badge variant="outline">{caseIsExternal(caseItem) ? '外部事实来源' : '执行步骤'}</Badge>
          </div>
          <p className="text-xs text-muted-foreground">{describeCaseBasis(caseItem)}</p>
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-xs">
              <thead className="bg-muted/40">
                <tr className="text-left">
                  <th className="px-2 py-1.5">样例编号</th>
                  {caseItem.columns.map((column) => (
                    <th key={column.key} className="px-2 py-1.5">
                      {columnLabel(column.key)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {caseItem.rows.map((row) => (
                  <tr key={row.id} className="border-t">
                    <td className="px-2 py-1.5 font-mono">{row.id}</td>
                    {caseItem.columns.map((column) => (
                      <td key={column.key} className="px-2 py-1.5">
                        {row.values[column.key] || '（未填写）'}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="flex flex-col gap-1">
            {caseItem.checks.map((check, checkIndex) => {
              const preview = caseIsExternal(caseItem)
                ? describeCheckPreview(check, caseItem, caseItem.rows[0])
                : null
              return (
                <li key={checkIndex}>
                  <span>{describeCheck(check, caseItem)}</span>
                  {preview && <span className="block text-muted-foreground">{preview}</span>}
                </li>
              )
            })}
          </ul>
        </div>
      ))}
    </div>
  )
}

export interface SuitePreviewBridge {
  preview: (input: {
    caseId: string
    rowId: string
    observation: PreviewObservationPayload
  }) => Promise<PreviewObservationResult>
}

const PREVIEW_STATUS_LABELS: Record<string, string> = {
  PASS: '通过',
  FAIL: '失败',
  UNKNOWN: '无法判定',
  SCORED: '已评分',
  UNSCORED: '未评分',
}

const PREVIEW_VERDICT_LABELS: Record<string, string> = {
  PASS: '通过',
  FAIL: '失败',
  UNKNOWN: '无法判定',
}

const PREVIEW_REASON_LABELS: Record<string, string> = {
  ASSERTION_FAILED: '断言不成立',
  MISSING_FACT: '缺少事实值',
  WINDOW_UNKNOWN: '观察窗口未核实',
  WINDOW_INCOMPLETE: '观察窗口不完整',
  INVALID_TYPE: '类型不兼容',
  NO_SCORE: '没有可用的评分值',
  EXTERNAL_EXECUTION_FAILED: '外部采集执行失败',
  MISSING_RECORD: '缺少观测记录',
}

const CHECK_OP_LABELS: Record<EditorCheck['op'], string> = {
  eq: '等于',
  gte: '至少',
  lte: '至多',
}

function previewValueText(value: unknown): string {
  if (value === null || value === undefined) return '（缺失）'
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'true（是）' : 'false（否）'
  return JSON.stringify(value)
}

function substitutedExpectedText(
  check: EditorCheck,
  row: EditorRow,
): { text: string; missing: boolean } {
  if (check.expectedSource === 'row') {
    const key = check.expectedRowKey.trim()
    if (!key) return { text: '未填写（未选择样例字段）', missing: true }
    const raw = row.values[key]?.trim() ?? ''
    if (raw === '') {
      return { text: `未填写（样例字段 ${columnLabel(key)}）`, missing: true }
    }
    return { text: `${raw}（来自样例字段 ${columnLabel(key)}）`, missing: false }
  }
  if (check.expectedType === 'bool') {
    if (check.expectedLiteral === 'true') return { text: '是（true）', missing: false }
    if (check.expectedLiteral === 'false') return { text: '否（false）', missing: false }
    return { text: '未填写', missing: true }
  }
  if (check.expectedLiteral.trim() === '') return { text: '未填写', missing: true }
  return { text: check.expectedLiteral, missing: false }
}

function editorCaseTableSpec(caseItem: EditorCase) {
  const sources = Object.fromEntries(
    caseItem.sources.map((source) => [
      source.name,
      Object.fromEntries(source.fields.map((field) => [field.name, field.type])),
    ]),
  )
  return {
    cases: [
      {
        id: caseItem.id,
        name: caseItem.name,
        rows: caseItem.rows.map((row) => ({ id: row.id, values: { ...row.values } })),
        sources,
        ...(caseItem.steps.length > 0
          ? { steps: caseItem.steps.map((step) => ({ id: step.id })) }
          : {}),
      },
    ],
  }
}

function SuiteCasePreview({
  caseItem,
  caseIndex,
  row,
  issues,
  otherDraftIssues,
  draftFingerprint,
  preview,
  idPrefix,
}: {
  caseItem: EditorCase
  caseIndex: number
  row: EditorRow
  issues: EditorIssue[]
  otherDraftIssues: EditorIssue[]
  draftFingerprint: string
  preview: SuitePreviewBridge
  idPrefix: string
}) {
  const external = caseIsExternal(caseItem)
  const tablePlan = useMemo<EvidenceTablePlan | null>(
    () =>
      external
        ? buildEvidenceTablePlan({
            spec: editorCaseTableSpec(caseItem),
            pairs: [{ case_id: caseItem.id, row_id: row.id }],
            repeats: 1,
          })
        : null,
    [caseItem, external, row.id],
  )
  const [draftRow, setDraftRow] = useState<ObservationDraftRow | null>(() =>
    tablePlan?.rows[0] ? newObservationDraftRow(tablePlan.rows[0]) : null,
  )
  const [entryOpen, setEntryOpen] = useState(false)
  const [jsonText, setJsonText] = useState('')
  const [showIssues, setShowIssues] = useState(false)
  const [tablePreviewOpen, setTablePreviewOpen] = useState(false)
  const [inputNotice, setInputNotice] = useState<string | null>(null)
  const [pendingEpoch, setPendingEpoch] = useState<number | null>(null)
  const [resultState, setResultState] = useState<{
    epoch: number
    fingerprint: string
    data: PreviewObservationResult
  } | null>(null)
  const [errorState, setErrorState] = useState<{
    epoch: number
    fingerprint: string
    message: string
  } | null>(null)

  const useTable =
    external &&
    tablePlan?.tableAvailable === true &&
    tablePlan.rows.length > 0 &&
    draftRow !== null
  const structureKey = external
    ? JSON.stringify({
        caseId: caseItem.id,
        rowId: row.id,
        object: row.values.object ?? '',
        sources: caseItem.sources,
        steps: caseItem.steps.length,
      })
    : 'json'
  const initialStructureRef = useRef(structureKey)
  useEffect(() => {
    if (initialStructureRef.current === structureKey) return
    initialStructureRef.current = structureKey
    setDraftRow(
      external && tablePlan?.rows[0] ? newObservationDraftRow(tablePlan.rows[0]) : null,
    )
    setJsonText('')
    setShowIssues(false)
    setInputNotice(null)
  }, [external, structureKey, tablePlan])

  const conversion = useMemo(
    () =>
      useTable && tablePlan && draftRow
        ? convertEvidenceDraft({ plan: tablePlan, rows: [draftRow] })
        : null,
    [useTable, tablePlan, draftRow],
  )
  const observationSignal = useTable ? JSON.stringify(draftRow) : jsonText
  const fingerprint = JSON.stringify({
    draftFingerprint,
    caseId: caseItem.id,
    rowId: row.id,
    observation: observationSignal,
    input: useTable ? 'table' : 'json',
  })
  const lastFingerprintRef = useRef(fingerprint)
  const epochRef = useRef(0)
  if (lastFingerprintRef.current !== fingerprint) {
    lastFingerprintRef.current = fingerprint
    epochRef.current += 1
  }
  const epoch = epochRef.current
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      epochRef.current += 1
    }
  }, [])
  const pending = pendingEpoch === epoch
  const visibleResult =
    resultState && resultState.epoch === epoch && resultState.fingerprint === fingerprint
      ? resultState.data
      : null
  const visibleError =
    errorState && errorState.epoch === epoch && errorState.fingerprint === fingerprint
      ? errorState.message
      : null

  const stepMode = external ? 'external' : 'steps'
  const parsedJson = useTable
    ? null
    : jsonText.trim() === ''
      ? null
      : parsePreviewObservationText(jsonText, stepMode)
  const hasObservation = useTable
    ? (conversion?.issues.length ?? 0) === 0 &&
      (conversion?.observations.length ?? 0) > 0
    : parsedJson?.ok === true
  const missingInputLabels = caseItem.columns
    .filter((column) => (row.values[column.key] ?? '').trim() === '')
    .map((column) => `${columnLabel(column.key)}（${column.key}）`)
  const missingEvidenceIssues = issues.filter(
    (issue) =>
      issue.path.includes('.sources') ||
      issue.path.includes('.steps') ||
      issue.path.includes('.columns'),
  )
  const missingCheckIssues = issues.filter((issue) => issue.path.includes('.checks'))
  const otherIssues = issues.filter(
    (issue) =>
      !missingEvidenceIssues.includes(issue) && !missingCheckIssues.includes(issue),
  )
  const evidenceRequirements = external
    ? caseItem.sources.map((source) => {
        const fields = source.fields
          .map(
            (field) =>
              `${fieldLabel(field.name || '（字段）')}（${field.name || '（字段）'}：${factTypeLabel(
                field.type,
              )}）`,
          )
          .join('、')
        return `${source.name || '（来源名）'}：${fields || '还没有字段'}`
      })
    : caseItem.steps.flatMap((step) =>
        (getOp(step.uses)?.outputs ?? []).map(
          (output) =>
            `${step.id || '（步骤）'} 输出 facts.${step.id || '（步骤）'}.${output.name}（${output.label}：${output.type}）`,
        ),
      )
  const missingExpectedFromChecks = caseItem.checks.filter((check) => {
    return substitutedExpectedText(check, row).missing
  })
  const blockedByCaseIssues = issues.length > 0
  const idBase = `${idPrefix}-preview-${caseItem.id}-${row.id}`

  async function runPreview() {
    setInputNotice(null)
    setErrorState(null)
    let observation: PreviewObservationPayload | null = null
    if (useTable && conversion) {
      if (conversion.issues.length > 0) {
        setShowIssues(true)
        setInputNotice(`有 ${conversion.issues.length} 项观测问题，修正后再试判。`)
        return
      }
      const converted = conversion.observations[0]
      if (!converted) {
        setInputNotice('尚未提供观测，尚未试判。')
        return
      }
      observation = observationToPreviewPayload(converted)
    } else {
      const parsed = parsePreviewObservationText(jsonText, stepMode)
      if (!parsed.ok) {
        setInputNotice(parsed.message)
        return
      }
      observation = {
        ...parsed.observation,
        case_id: caseItem.id,
        row_id: row.id,
        rep: 1,
      }
    }
    const requestEpoch = epoch
    const requestFingerprint = fingerprint
    setPendingEpoch(requestEpoch)
    setTablePreviewOpen(false)
    try {
      const result = await preview.preview({
        caseId: caseItem.id,
        rowId: row.id,
        observation,
      })
      if (
        !mountedRef.current ||
        epochRef.current !== requestEpoch ||
        lastFingerprintRef.current !== requestFingerprint
      ) {
        return
      }
      setResultState({ epoch: requestEpoch, fingerprint: requestFingerprint, data: result })
      setErrorState(null)
    } catch (error) {
      if (
        !mountedRef.current ||
        epochRef.current !== requestEpoch ||
        lastFingerprintRef.current !== requestFingerprint
      ) {
        return
      }
      setErrorState({
        epoch: requestEpoch,
        fingerprint: requestFingerprint,
        message: formatApiError(error),
      })
      setResultState(null)
    } finally {
      if (mountedRef.current && epochRef.current === requestEpoch) {
        setPendingEpoch(null)
      }
    }
  }

  return (
    <section
      aria-label={`发布前试判 用例 ${caseIndex + 1} 样例 ${row.id}`}
      className="flex flex-col gap-3 rounded-md border bg-muted/20 p-3"
    >
      <div>
        <h4 className="text-sm font-medium">发布前试判（只检验规则）</h4>
        <p className="text-xs text-muted-foreground">
          选中样例 {row.id}（第 1 次重复）。只使用你填写的已有观测按同一套规则判定，不访问被测系统，不产生正式版本、运行、问题、报告、发布检查或
          Worker 调度。
        </p>
      </div>

      <div className="grid gap-2 text-xs sm:grid-cols-2">
        <div className="flex flex-col gap-1 rounded-md border bg-background p-2">
          <span className="font-medium">缺失的输入</span>
          {missingInputLabels.length > 0 ? (
            <ul className="list-disc pl-4 text-muted-foreground">
              {missingInputLabels.map((label) => (
                <li key={label}>{label} 未填写</li>
              ))}
            </ul>
          ) : (
            <span className="text-muted-foreground">当前样例输入已填写</span>
          )}
        </div>
        <div className="flex flex-col gap-1 rounded-md border bg-background p-2">
          <span className="font-medium">取证要求</span>
          {evidenceRequirements.length > 0 ? (
            <ul className="list-disc pl-4 text-muted-foreground">
              {evidenceRequirements.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          ) : (
            <span className="text-destructive">缺失取证：还没有声明外部来源或执行步骤</span>
          )}
        </div>
        <div className="flex flex-col gap-1 rounded-md border bg-background p-2">
          <span className="font-medium">缺失的预期与待补内容</span>
          {missingEvidenceIssues.length === 0 &&
          missingCheckIssues.length === 0 &&
          otherIssues.length === 0 &&
          missingExpectedFromChecks.length === 0 ? (
            <span className="text-muted-foreground">当前用例没有待补内容</span>
          ) : (
            <ul className="list-disc pl-4 text-destructive">
              {[
                ...new Set([
                  ...issues.map((issue) => issue.message),
                  ...missingExpectedFromChecks.map(
                    (check) => `检查项 ${check.id || '（未命名）'} 缺少预期值`,
                  ),
                ]),
              ].map((message) => (
                <li key={message}>{message}</li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex flex-col gap-1 rounded-md border bg-background p-2">
          <span className="font-medium">下一步</span>
          <p className="text-muted-foreground">
            {blockedByCaseIssues
              ? '请先修正当前用例的待补内容；其他用例未完成时，合法的选中用例仍可独立试判。'
              : '在下方填写一条已有观测，再点击“试判这一条”查看每项预期、实际与判定。'}
          </p>
          {otherDraftIssues.length > 0 && (
            <p className="text-warning">
              整集发布前还有 {otherDraftIssues.length}{' '}
              项其他用例或草稿内容待补；当前合法选中的用例可独立试判。
            </p>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <h5 className="text-xs font-medium">代入后的检查</h5>
        {caseItem.checks.length === 0 ? (
          <p className="text-xs text-destructive">缺失预期：还没有检查项</p>
        ) : (
          <ul className="flex flex-col gap-1 text-xs">
            {caseItem.checks.map((check, checkIndex) => {
              const expected = substitutedExpectedText(check, row)
              const countPreview = describeCheckPreview(check, caseItem, row)
              return (
                <li key={`${check.id}-${checkIndex}`} className="rounded-md border bg-background p-2">
                  <span className="font-medium">{check.id || `检查项 ${checkIndex + 1}`}</span>
                  ：读取 <span className="font-mono">{check.actual || '（未选择）'}</span>{' '}
                  {CHECK_OP_LABELS[check.op]}{' '}
                  <span className={expected.missing ? 'text-destructive' : 'font-medium'}>
                    {expected.text}
                  </span>
                  （{check.block ? '关键项' : '非关键项'}
                  {checkRequiresWindow(caseItem, check) ? '，依赖完整观察窗口' : ''}）
                  {countPreview && (
                    <span className="block text-muted-foreground">{countPreview}</span>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h5 className="text-xs font-medium">已有观测录入</h5>
          {!entryOpen && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`填写已有观测 用例 ${caseIndex + 1} 样例 ${row.id}`}
              onClick={() => setEntryOpen(true)}
            >
              填写已有观测
            </Button>
          )}
        </div>
        {entryOpen && (
          <>
            {useTable && conversion ? (
              <EvidenceTable
                plan={tablePlan}
                rows={draftRow ? [draftRow] : []}
                onChangeRow={(next) => {
                  setDraftRow(next)
                  setShowIssues(false)
                  setInputNotice(null)
                }}
                issues={conversion.issues}
                showIssues={showIssues}
                preview={conversion}
                previewOpen={tablePreviewOpen}
                onPreview={() => setTablePreviewOpen((previous) => !previous)}
              />
            ) : (
              <Field>
                <FieldLabel htmlFor={`${idBase}-observation`}>
                  {external
                    ? '单条外部观测（JSON）'
                    : '已有步骤观测（JSON：source_id 与 facts）'}
                </FieldLabel>
                <Textarea
                  id={`${idBase}-observation`}
                  aria-label="试判观测 JSON"
                  value={jsonText}
                  onChange={(event) => {
                    setJsonText(event.target.value)
                    setInputNotice(null)
                  }}
                  placeholder={
                    external
                      ? '{"evidence":[{"source":"business","step":1,"object":"样例业务对象","observed_at_ms":1760000000000,"facts":{"issued_count":1}}]}'
                      : '{"source_id":"collected-1","facts":{"lookup":{"found":true,"build":"v1"}}}'
                  }
                  className="min-h-24 font-mono text-xs"
                  autoComplete="off"
                />
                {external && tablePlan?.reason && (
                  <p className="text-xs text-muted-foreground">
                    当前用例无法用单条观测表格无损表示：{tablePlan.reason}
                  </p>
                )}
              </Field>
            )}
            {inputNotice && <p className="text-xs text-destructive">{inputNotice}</p>}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                aria-label={`试判这一条 用例 ${caseIndex + 1} 样例 ${row.id}`}
                disabled={pending || blockedByCaseIssues}
                onClick={() => void runPreview()}
              >
                {pending ? '试判中…' : '试判这一条'}
              </Button>
              <span className="text-xs text-muted-foreground">
                试判只检验规则，不会写入正式结果。
              </span>
            </div>
          </>
        )}
        {!entryOpen && (
          <p className="text-xs text-muted-foreground">
            点击“填写已有观测”后可录入一条已有观测并试判这一条。
          </p>
        )}
      </div>

      {visibleError && <ErrorAlert>{visibleError}</ErrorAlert>}
      {!visibleResult && !pending && !visibleError && (
        <p className="text-xs text-muted-foreground">
          {hasObservation
            ? '尚未试判：已有观测待试判，点击“试判这一条”查看每项判定。'
            : '尚未试判：尚未提供观测，请先填写一条已有观测。'}
        </p>
      )}
      {pending && <p className="text-xs text-muted-foreground">试判中…</p>}
      {visibleResult && (
        <section aria-label="试判结果" className="flex flex-col gap-2 rounded-md border bg-background p-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <h5 className="text-sm font-medium">
              试判结论：
              <Badge
                variant={
                  visibleResult.verdict === 'PASS'
                    ? 'success'
                    : visibleResult.verdict === 'FAIL'
                      ? 'destructive'
                      : 'warning'
                }
              >
                {PREVIEW_VERDICT_LABELS[visibleResult.verdict]}
              </Badge>
            </h5>
            <span className="text-muted-foreground">
              第 {visibleResult.revision} 次保存的草稿 · 用例 {visibleResult.case_id} · 样例{' '}
              {visibleResult.row_id} · 第 {visibleResult.rep} 次重复
            </span>
          </div>
          <p className="text-muted-foreground">
            试判只检验规则：依据你填写的已有观测给出逐项结果，不访问被测系统，不产生正式版本、运行、问题、报告或发布检查。
          </p>
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full">
              <thead className="bg-muted/40 text-left">
                <tr>
                  <th className="px-2 py-1.5 font-medium">检查项</th>
                  <th className="px-2 py-1.5 font-medium">预期（代入后）</th>
                  <th className="px-2 py-1.5 font-medium">实际</th>
                  <th className="px-2 py-1.5 font-medium">判定</th>
                  <th className="px-2 py-1.5 font-medium">说明</th>
                </tr>
              </thead>
              <tbody>
                {visibleResult.checks.map((check, checkIndex) => (
                  <tr key={`${check.id}-${checkIndex}`} className="border-t align-top">
                    <td className="px-2 py-1.5 font-mono">{check.id}</td>
                    <td className="px-2 py-1.5">{previewValueText(check.expected)}</td>
                    <td className="px-2 py-1.5">{previewValueText(check.actual)}</td>
                    <td className="px-2 py-1.5">
                      {PREVIEW_STATUS_LABELS[check.status] ?? check.status}
                    </td>
                    <td className="px-2 py-1.5">
                      {check.reason
                        ? `${PREVIEW_REASON_LABELS[check.reason] ?? check.reason}（${check.reason}）`
                        : '—'}
                      {check.block ? ' · 关键项' : ' · 非关键项'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {visibleResult.gaps.length > 0 && (
            <div aria-label="试判缺口" className="flex flex-col gap-1">
              <span className="font-medium">缺口</span>
              <ul className="list-disc pl-4 text-warning">
                {visibleResult.gaps.map((gap, gapIndex) => (
                  <li key={`${gap.code}-${gapIndex}`}>
                    {gap.message}（{gap.code}）
                  </li>
                ))}
              </ul>
            </div>
          )}
          {!visibleResult.publish_ready && (
            <p className="text-warning">整集发布尚未具备条件，当前仅完成选中样例的规则试判。</p>
          )}
        </section>
      )}
    </section>
  )
}

export function SuiteEditor({
  state,
  onChange,
  issues,
  showErrors,
  idPrefix = 'suite-editor',
  discoveryMode = false,
  preview,
}: {
  state: SuiteEditorState
  onChange: (next: SuiteEditorState) => void
  issues: EditorIssue[]
  showErrors: boolean
  idPrefix?: string
  discoveryMode?: boolean
  preview?: SuitePreviewBridge
}) {
  const [advancedOpen, setAdvancedOpen] = useState<Record<string, boolean>>({})
  const [selectedSamples, setSelectedSamples] = useState<Record<string, number>>({})
  const [openChecks, setOpenChecks] = useState<Record<string, boolean>>({})
  const [sampleImportOpen, setSampleImportOpen] = useState<Record<string, boolean>>({})
  const caseRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const previousShowErrors = useRef(false)

  function updateCase(index: number, next: EditorCase) {
    onChange({
      ...state,
      cases: state.cases.map((caseItem, i) => (i === index ? next : caseItem)),
    })
  }

  function addCase() {
    onChange({ ...state, cases: [...state.cases, newBlankCase(state.cases)] })
  }

  function addExternalCase() {
    onChange({ ...state, cases: [...state.cases, newExternalCase(state.cases)] })
  }

  function removeCase(index: number) {
    onChange({ ...state, cases: state.cases.filter((_, i) => i !== index) })
  }

  function changeGoal(nextGoal: string) {
    const previousAuto = autoSuiteName(state.goal)
    const nextName =
      state.name === previousAuto || state.name === ''
        ? autoSuiteName(nextGoal)
        : state.name
    onChange({ ...state, goal: nextGoal, name: nextName })
  }

  function addSample(caseIndex: number) {
    const caseItem = state.cases[caseIndex]
    if (!caseItem) return
    const row = newEditorRow(caseItem)
    updateCase(caseIndex, { ...caseItem, rows: [...caseItem.rows, row] })
    setSelectedSamples((previous) => ({
      ...previous,
      [caseItem.id]: caseItem.rows.length,
    }))
    requestAnimationFrame(() => {
      const key = caseItem.columns[0]?.key
      if (!key) return
      document
        .getElementById(`${idPrefix}-case-${caseIndex}-row-${caseItem.rows.length}-${key}`)
        ?.focus()
    })
  }

  function removeSample(caseIndex: number, rowIndex: number) {
    const caseItem = state.cases[caseIndex]
    if (!caseItem) return
    const rows = caseItem.rows.filter((_, i) => i !== rowIndex)
    updateCase(caseIndex, { ...caseItem, rows })
    setSelectedSamples((previous) => {
      const current = previous[caseItem.id] ?? 0
      const shifted = rowIndex < current ? current - 1 : current
      return {
        ...previous,
        [caseItem.id]: Math.max(0, Math.min(shifted, rows.length - 1)),
      }
    })
  }

  function updateSampleValue(caseIndex: number, rowIndex: number, key: string, value: string) {
    const caseItem = state.cases[caseIndex]
    if (!caseItem) return
    updateCase(caseIndex, {
      ...caseItem,
      rows: caseItem.rows.map((row, i) =>
        i === rowIndex ? { ...row, values: { ...row.values, [key]: value } } : row,
      ),
    })
  }

  function addStep(caseIndex: number) {
    const caseItem = state.cases[caseIndex]
    if (!caseItem) return
    const step = newEditorStep()
    step.id = nextId(
      'step',
      caseItem.steps.map((item) => item.id),
    )
    updateCase(caseIndex, { ...caseItem, steps: [...caseItem.steps, step] })
  }

  function addCheck(caseIndex: number) {
    const caseItem = state.cases[caseIndex]
    if (!caseItem) return
    const id = nextId(
      'check',
      caseItem.checks.map((item) => item.id),
    )
    const readStep = caseItem.steps.find((step) => step.uses === 'browser.read@1')
    const check =
      discoveryMode && !caseIsExternal(caseItem)
        ? newEditorCheck('browser.read@1', readStep?.id ?? '', id)
        : newCheckForCase(caseItem, id)
    updateCase(caseIndex, { ...caseItem, checks: [...caseItem.checks, check] })
  }

  function focusElement(element: HTMLElement | null | undefined) {
    if (!element) return
    element.focus()
    element.scrollIntoView({ block: 'center' })
  }

  function focusCaseFallback(caseIndex: number) {
    requestAnimationFrame(() => {
      const caseItem = state.cases[caseIndex]
      const root = caseItem ? caseRefs.current[caseItem.id] : null
      const invalid = root?.querySelector<HTMLElement>(
        '[data-invalid="true"] input, [data-invalid="true"] select, [data-invalid="true"] textarea',
      )
      const fallback = root?.querySelector<HTMLElement>('input, select, textarea')
      focusElement(invalid ?? fallback)
    })
  }

  function revealIssue(issue: EditorIssue) {
    const path = issue.path
    if (path === 'name') {
      focusElement(document.getElementById(`${idPrefix}-name`))
      return
    }
    if (path === 'goal') {
      focusElement(document.getElementById(`${idPrefix}-goal`))
      return
    }
    if (path === 'cases') {
      focusElement(document.querySelector<HTMLElement>('[data-add-case]'))
      return
    }
    const match = path.match(/^cases\.(\d+)(?:\.(.*))?$/)
    if (!match) return
    const caseIndex = Number(match[1])
    const rest = match[2] ?? ''
    const caseItem = state.cases[caseIndex]
    if (!caseItem) return
    if (rest.startsWith('rows.')) {
      const rowMatch = rest.match(/^rows\.(\d+)/)
      if (rowMatch && !advancedOpen[caseItem.id]) {
        setSelectedSamples((previous) => ({
          ...previous,
          [caseItem.id]: Number(rowMatch[1]),
        }))
      }
      focusCaseFallback(caseIndex)
      return
    }
    if (
      rest.startsWith('columns') ||
      rest === 'steps' ||
      rest.startsWith('steps.') ||
      rest === 'sources' ||
      rest.startsWith('sources.') ||
      rest === 'checks' ||
      rest.startsWith('checks.')
    ) {
      setAdvancedOpen((previous) => ({ ...previous, [caseItem.id]: true }))
      focusCaseFallback(caseIndex)
      return
    }
    focusCaseFallback(caseIndex)
  }

  function fixIssue(issue: EditorIssue) {
    const path = issue.path
    if (path === 'cases') {
      if (state.cases.length === 0) {
        addCase()
        requestAnimationFrame(() => {
          const root = document.querySelector<HTMLElement>(
            `[data-case-index="${state.cases.length}"]`,
          )
          focusElement(root?.querySelector<HTMLElement>('input, select, textarea'))
        })
        return
      }
      focusCaseFallback(0)
      return
    }
    const match = path.match(/^cases\.(\d+)(?:\.(.*))?$/)
    if (!match) {
      revealIssue(issue)
      return
    }
    const caseIndex = Number(match[1])
    const rest = match[2] ?? ''
    const caseItem = state.cases[caseIndex]
    if (!caseItem) {
      revealIssue(issue)
      return
    }
    if (rest === 'rows') {
      addSample(caseIndex)
      return
    }
    if (rest === 'steps') {
      addStep(caseIndex)
      revealIssue(issue)
      return
    }
    if (rest === 'checks') {
      addCheck(caseIndex)
      revealIssue(issue)
      return
    }
    const rowValue = rest.match(/^rows\.(\d+)\.values\.(.+)$/)
    if (rowValue) {
      const rowIndex = Number(rowValue[1])
      const key = rowValue[2]
      if (!advancedOpen[caseItem.id]) {
        setSelectedSamples((previous) => ({
          ...previous,
          [caseItem.id]: rowIndex,
        }))
        requestAnimationFrame(() => {
          focusElement(
            document.getElementById(`${idPrefix}-case-${caseIndex}-row-${rowIndex}-${key}`),
          )
        })
        return
      }
      revealIssue(issue)
      return
    }
    revealIssue(issue)
  }

  useEffect(() => {
    if (!showErrors) {
      previousShowErrors.current = false
      return
    }
    if (previousShowErrors.current) return
    previousShowErrors.current = true
    if (issues.length > 0) revealIssue(issues[0])
    // Reveal only the first invalid field when a publish attempt fails.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showErrors, issues])

  const casesIssues = issues.filter((issue) => issue.path === 'cases')
  const regressionSources = readRegressionSources(state.uiMeta)
  const draftFingerprint = JSON.stringify(state)

  return (
    <div id={`${idPrefix}-editor-root`} className="flex flex-col gap-6">
      <FieldGroup className="grid gap-4 sm:grid-cols-2">
        <Field data-invalid={issueAt(issues, 'name', showErrors) ? true : undefined}>
          <FieldLabel htmlFor={`${idPrefix}-name`}>测试集名称</FieldLabel>
          <Input
            id={`${idPrefix}-name`}
            value={state.name}
            aria-invalid={issueAt(issues, 'name', showErrors) ? true : undefined}
            onChange={(event) => onChange({ ...state, name: event.target.value })}
            autoComplete="off"
          />
          <FieldError>{issueAt(issues, 'name', showErrors)}</FieldError>
        </Field>
        <Field data-invalid={issueAt(issues, 'goal', showErrors) ? true : undefined}>
          <FieldLabel htmlFor={`${idPrefix}-goal`}>业务任务</FieldLabel>
          <Input
            id={`${idPrefix}-goal`}
            value={state.goal}
            aria-invalid={issueAt(issues, 'goal', showErrors) ? true : undefined}
            onChange={(event) => changeGoal(event.target.value)}
            autoComplete="off"
          />
          <FieldError>{issueAt(issues, 'goal', showErrors)}</FieldError>
        </Field>
      </FieldGroup>

      {regressionSources.length > 0 && (
        <section
          id={`${idPrefix}-regression-sources`}
          aria-label="草稿级来源回链"
          className="flex flex-col gap-2 rounded-lg border bg-muted/20 p-3"
        >
          <h3 className="text-sm font-medium">收录来源（草稿级回链）</h3>
          <p className="text-xs text-muted-foreground">
            以下记录回归用例来自哪次运行、样例测试、可选测试问题与检查项；该链接不等于复验关系，也不是发布后的探索复核 source。
          </p>
          <ul className="flex flex-col gap-2 text-xs">
            {regressionSources.map((source, index) => (
              <li
                key={`${source.run_id}:${source.trial_id}:${source.check_id}:${source.case_id}:${source.row_id}:${index}`}
                className="flex flex-wrap gap-x-3 gap-y-1 rounded-md border bg-background px-2 py-1.5"
              >
                <a
                  href={`/runs/${encodeURIComponent(source.run_id)}`}
                  className="font-mono underline underline-offset-3 hover:text-foreground"
                >
                  原运行 {source.run_id}
                </a>
                <span>
                  样例测试 <span className="font-mono">{source.trial_id}</span>
                </span>
                {source.finding_id && (
                  <span>
                    测试问题 <span className="font-mono">{source.finding_id}</span>
                  </span>
                )}
                <span>
                  检查项 <span className="font-mono">{source.check_id}</span>
                </span>
                <span>
                  原样例 <span className="font-mono">{source.case_id}/{source.row_id}</span>
                  {source.rep === undefined ? '' : ` 第 ${source.rep} 次`}
                </span>
                <span>
                  原测试集版本 <span className="font-mono">{source.suite_id}</span> v
                  {source.suite_version}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="flex flex-col gap-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium">用例清单</h3>
            <p className="text-xs text-muted-foreground">
              逐项核对每个用例的输入样例、验收条件、核对依据和待补内容；定位方式、超时、类型、引用和完整定义可在高级编辑中展开。
            </p>
          </div>
          {!discoveryMode && (
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={addExternalCase}
                data-add-external-case
              >
                <PlusIcon />
                添加外部来源用例
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={addCase} data-add-case>
                <PlusIcon />
                添加用例
              </Button>
            </div>
          )}
        </div>
        {state.cases.length === 0 && (
          <div className="flex flex-col gap-2 rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
            <p>还没有用例。点击“添加用例”或“添加外部来源用例”后继续补充样例、取证来源、步骤和检查项。</p>
            {casesIssues.length > 0 && <IssueGaps issues={casesIssues} onFix={fixIssue} />}
          </div>
        )}
        {state.cases.length > 0 && casesIssues.length > 0 && (
          <div className="rounded-md border border-destructive/30 bg-destructive/5 p-2">
            <IssueGaps issues={casesIssues} onFix={fixIssue} />
          </div>
        )}
        {state.cases.map((caseItem, caseIndex) => {
          const prefix = `cases.${caseIndex}`
          const caseIssues = issues.filter(
            (issue) => issue.path === prefix || issue.path.startsWith(`${prefix}.`),
          )
          const caseGapIssues = caseIssues.filter(
            (issue) => !new RegExp(`^cases\\.${caseIndex}\\.rows\\.\\d+\\.`).test(issue.path),
          )
          const otherDraftIssues = issues.filter(
            (issue) => issue.path !== prefix && !issue.path.startsWith(`${prefix}.`),
          )
          const isAdvanced = advancedOpen[caseItem.id] === true
          const external = caseIsExternal(caseItem)
          const sourceFieldColumns = caseItem.sources.flatMap((source) =>
            source.fields.map((field) => ({ source, field })),
          )
          const rawSelected = selectedSamples[caseItem.id] ?? 0
          const selectedIndex =
            caseItem.rows.length > 0 ? Math.min(rawSelected, caseItem.rows.length - 1) : 0
          const selectedRow = caseItem.rows[selectedIndex]
          const previewCaseIssues = issues.filter(
            (issue) =>
              (issue.path === prefix || issue.path.startsWith(`${prefix}.`)) &&
              (!issue.path.startsWith(`${prefix}.rows.`) ||
                issue.path.startsWith(`${prefix}.rows.${selectedIndex}.`)),
          )
          const checksNode =
            caseItem.checks.length === 0 ? (
              <span className="text-xs text-muted-foreground">还没有检查项</span>
            ) : (
              <ul className="flex flex-col gap-1">
                {caseItem.checks.map((check, checkIndex) => {
                  const preview = external
                    ? describeCheckPreview(check, caseItem, selectedRow)
                    : null
                  return (
                    <li key={checkIndex}>
                      <span>{describeCheck(check, caseItem)}</span>
                      {preview && (
                        <span className="block text-muted-foreground">{preview}</span>
                      )}
                    </li>
                  )
                })}
              </ul>
            )
          const basisNode = (
            <span
              className={
                caseItem.steps.length === 0 && !external
                  ? 'text-xs text-muted-foreground'
                  : undefined
              }
            >
              {describeCaseBasis(caseItem)}
            </span>
          )
          return (
            <div
              key={caseItem.id}
              data-case-index={caseIndex}
              ref={(element) => {
                caseRefs.current[caseItem.id] = element
              }}
              className="flex flex-col gap-4 rounded-xl border p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-medium">用例 {caseIndex + 1}</h3>
                  {isAdvanced || external ? (
                    <span className="text-sm">
                      {caseItem.name || '（未填写用例名称）'}
                    </span>
                  ) : (
                    <Field
                      data-invalid={
                        issueAt(issues, `${prefix}.name`, showErrors) ? true : undefined
                      }
                      className="min-w-52"
                    >
                      <Input
                        aria-label={`用例 ${caseIndex + 1} 名称`}
                        value={caseItem.name}
                        aria-invalid={
                          issueAt(issues, `${prefix}.name`, showErrors) ? true : undefined
                        }
                        onChange={(event) =>
                          updateCase(caseIndex, { ...caseItem, name: event.target.value })
                        }
                        autoComplete="off"
                        className="h-8"
                      />
                      <FieldError>{issueAt(issues, `${prefix}.name`, showErrors)}</FieldError>
                    </Field>
                  )}
                  <span className="font-mono text-xs text-muted-foreground">{caseItem.id}</span>
                  <Badge variant="outline">{external ? '外部事实来源' : '执行步骤'}</Badge>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={`导入用例 ${caseIndex + 1} 样例`}
                    onClick={() =>
                      setSampleImportOpen((previous) => ({
                        ...previous,
                        [caseItem.id]: !previous[caseItem.id],
                      }))
                    }
                  >
                    <UploadIcon />
                    导入样例
                  </Button>
                  {!isAdvanced && (
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={`为用例 ${caseIndex + 1} 添加样例`}
                        onClick={() => addSample(caseIndex)}
                      >
                        <PlusIcon />
                        添加样例
                      </Button>
                      {!external && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          aria-label={`为用例 ${caseIndex + 1} 添加步骤`}
                          onClick={() => addStep(caseIndex)}
                        >
                          <PlusIcon />
                          添加步骤
                        </Button>
                      )}
                      {!external && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          aria-label={`为用例 ${caseIndex + 1} 添加检查项`}
                          onClick={() => addCheck(caseIndex)}
                        >
                          <PlusIcon />
                          添加检查项
                        </Button>
                      )}
                    </>
                  )}
                  <Button
                    type="button"
                    variant={isAdvanced ? 'default' : 'outline'}
                    size="sm"
                    aria-label={
                      isAdvanced
                        ? `返回用例 ${caseIndex + 1} 清单`
                        : `高级编辑用例 ${caseIndex + 1}`
                    }
                    onClick={() =>
                      setAdvancedOpen((previous) => ({
                        ...previous,
                        [caseItem.id]: !isAdvanced,
                      }))
                    }
                  >
                    {isAdvanced ? '返回清单' : '高级编辑'}
                  </Button>
                </div>
              </div>

              {caseGapIssues.length > 0 && (
                <div className="flex flex-col gap-1 rounded-md border border-destructive/30 bg-destructive/5 p-2">
                  <p className="text-xs font-medium text-destructive">待补内容</p>
                  <IssueGaps issues={caseGapIssues} onFix={fixIssue} />
                </div>
              )}

              {sampleImportOpen[caseItem.id] && (
                <SampleImportPanel
                  state={state}
                  caseIndex={caseIndex}
                  caseItem={caseItem}
                  idPrefix={`${idPrefix}-case-${caseIndex}`}
                  onChange={onChange}
                  onCancel={() =>
                    setSampleImportOpen((previous) => ({
                      ...previous,
                      [caseItem.id]: false,
                    }))
                  }
                />
              )}

              {isAdvanced ? (
                <CaseEditor
                  caseItem={caseItem}
                  caseIndex={caseIndex}
                  onChange={(next) => updateCase(caseIndex, next)}
                  onRemove={() => removeCase(caseIndex)}
                  canRemove={state.cases.length > 1 && !discoveryMode}
                  issues={issues}
                  showErrors={showErrors}
                  idPrefix={idPrefix}
                  discoveryMode={discoveryMode}
                />
              ) : (
                <>
                  <div className="overflow-x-auto rounded-md border">
                    <table className="w-full text-sm">
                      <thead className="bg-muted/40">
                        <tr className="text-left text-xs font-medium">
                          <th className="px-2 py-2">用例</th>
                          <th className="px-2 py-2">输入样例</th>
                          {sourceFieldColumns.map(({ source, field }, columnIndex) => (
                            <th key={`${source.name}.${field.name}-${columnIndex}`} className="px-2 py-2">
                              {fieldLabel(field.name)}
                            </th>
                          ))}
                          <th className="px-2 py-2">验收条件</th>
                          <th className="px-2 py-2">核对依据</th>
                          <th className="px-2 py-2">待补内容</th>
                          <th className="px-2 py-2">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {caseItem.rows.length === 0 ? (
                          <tr className="border-t">
                            <td className="px-2 py-2">
                              {caseItem.name || '（未填写用例名称）'}
                            </td>
                            <td className="px-2 py-2 text-xs text-muted-foreground">
                              还没有样例
                            </td>
                            {sourceFieldColumns.map(({ source, field }, columnIndex) => (
                              <td
                                key={`${source.name}.${field.name}-${columnIndex}`}
                                className="px-2 py-2 text-xs text-muted-foreground"
                              >
                                导入时填写
                              </td>
                            ))}
                            <td className="px-2 py-2 text-xs">{checksNode}</td>
                            <td className="px-2 py-2 text-xs">{basisNode}</td>
                            <td className="px-2 py-2 text-xs text-muted-foreground">
                              {issueAt(issues, `${prefix}.rows`, true) ?? '无'}
                            </td>
                            <td className="px-2 py-2">
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                onClick={() => addSample(caseIndex)}
                              >
                                添加样例
                              </Button>
                            </td>
                          </tr>
                        ) : (
                          caseItem.rows.map((row, rowIndex) => {
                            const rowIssues = issues.filter((issue) =>
                              issue.path.startsWith(`${prefix}.rows.${rowIndex}.`),
                            )
                            return (
                              <tr
                                key={row.id}
                                className="border-t align-top"
                                data-invalid={rowIssues.length > 0 ? true : undefined}
                              >
                                <td className="px-2 py-2">
                                  {caseItem.name || '（未填写用例名称）'}
                                </td>
                                <td className="px-2 py-2">
                                  <span className="font-mono text-xs">{row.id}</span>
                                  <span className="mt-1 block text-xs text-muted-foreground">
                                    {sampleSummary(caseItem, row)}
                                  </span>
                                </td>
                                {sourceFieldColumns.map(({ source, field }, columnIndex) => (
                                  <td
                                    key={`${source.name}.${field.name}-${columnIndex}`}
                                    className="px-2 py-2 text-xs text-muted-foreground"
                                  >
                                    导入时填写
                                  </td>
                                ))}
                                <td className="px-2 py-2 text-xs">{checksNode}</td>
                                <td className="px-2 py-2 text-xs">{basisNode}</td>
                                <td className="px-2 py-2 text-xs">
                                  {rowIssues.length === 0 ? (
                                    <span className="text-muted-foreground">无</span>
                                  ) : (
                                    <IssueGaps issues={rowIssues} onFix={fixIssue} />
                                  )}
                                </td>
                                <td className="space-x-1 whitespace-nowrap px-2 py-2">
                                  <Button
                                    type="button"
                                    variant={
                                      selectedIndex === rowIndex ? 'secondary' : 'outline'
                                    }
                                    size="xs"
                                    aria-label={`编辑用例 ${caseIndex + 1} 第 ${rowIndex + 1} 个样例`}
                                    onClick={() => {
                                      setSelectedSamples((previous) => ({
                                        ...previous,
                                        [caseItem.id]: rowIndex,
                                      }))
                                      if (isAdvanced) {
                                        setAdvancedOpen((previous) => ({
                                          ...previous,
                                          [caseItem.id]: false,
                                        }))
                                      }
                                    }}
                                  >
                                    {selectedIndex === rowIndex ? '正在编辑' : '编辑样例'}
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="xs"
                                    aria-label={`删除用例 ${caseIndex + 1} 第 ${rowIndex + 1} 个样例`}
                                    onClick={() => removeSample(caseIndex, rowIndex)}
                                  >
                                    <Trash2Icon />
                                  </Button>
                                </td>
                              </tr>
                            )
                          })
                        )}
                      </tbody>
                    </table>
                  </div>

                  {selectedRow && (
                    <div className="flex flex-col gap-3 rounded-md border bg-muted/20 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h4 className="text-sm font-medium">
                          当前编辑样例：用例 {caseIndex + 1} 第 {selectedIndex + 1} 个样例
                        </h4>
                        <span className="font-mono text-xs text-muted-foreground">
                          {selectedRow.id}
                        </span>
                      </div>
                      {caseItem.columns.length === 0 ? (
                        <p className="text-xs text-muted-foreground">
                          还没有输入字段，请到高级编辑中添加列。
                        </p>
                      ) : (
                        <div className="grid gap-3 sm:grid-cols-3">
                          {caseItem.columns.map((column) => {
                            const cellPath = `${prefix}.rows.${selectedIndex}.values.${column.key}`
                            const cellError = issueAt(issues, cellPath, showErrors)
                            const cellLabel = `用例 ${caseIndex + 1} 第 ${selectedIndex + 1} 个样例 ${columnLabel(column.key)}`
                            const inputId = `${idPrefix}-case-${caseIndex}-row-${selectedIndex}-${column.key}`
                            return (
                              <Field key={column.key} data-invalid={cellError ? true : undefined}>
                                <FieldLabel htmlFor={inputId}>
                                  {columnLabel(column.key)}
                                </FieldLabel>
                                {column.type === 'bool' ? (
                                  <NativeSelect
                                    id={inputId}
                                    aria-label={cellLabel}
                                    size="sm"
                                    value={selectedRow.values[column.key] ?? ''}
                                    onChange={(event) =>
                                      updateSampleValue(
                                        caseIndex,
                                        selectedIndex,
                                        column.key,
                                        event.target.value,
                                      )
                                    }
                                    aria-invalid={cellError ? true : undefined}
                                  >
                                    <NativeSelectOption value="">请选择</NativeSelectOption>
                                    <NativeSelectOption value="true">是</NativeSelectOption>
                                    <NativeSelectOption value="false">否</NativeSelectOption>
                                  </NativeSelect>
                                ) : (
                                  <Input
                                    id={inputId}
                                    aria-label={cellLabel}
                                    inputMode={column.type === 'int' ? 'numeric' : undefined}
                                    value={selectedRow.values[column.key] ?? ''}
                                    onChange={(event) =>
                                      updateSampleValue(
                                        caseIndex,
                                        selectedIndex,
                                        column.key,
                                        event.target.value,
                                      )
                                    }
                                    autoComplete="off"
                                    className="h-8"
                                    aria-invalid={cellError ? true : undefined}
                                  />
                                )}
                                <FieldError>{cellError}</FieldError>
                              </Field>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {preview && selectedRow && (
                    <SuiteCasePreview
                      key={`${caseItem.id}:${selectedRow.id}`}
                      caseItem={caseItem}
                      caseIndex={caseIndex}
                      row={selectedRow}
                      issues={previewCaseIssues}
                      otherDraftIssues={otherDraftIssues}
                      draftFingerprint={draftFingerprint}
                      preview={preview}
                      idPrefix={idPrefix}
                    />
                  )}

                  {external && (
                    <section className="flex flex-col gap-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <h4 className="text-sm font-medium">验收条件与判定预览</h4>
                          <p className="text-xs text-muted-foreground">
                            按业务含义选择读取哪个值、等于/至少/至多与预期值；零条是否通过、缺证和窗口未核实的判定会随规则更新。
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          aria-label={`为用例 ${caseIndex + 1} 添加检查项`}
                          onClick={() => addCheck(caseIndex)}
                        >
                          <PlusIcon />
                          添加检查项
                        </Button>
                      </div>
                      <FieldError>{issueAt(issues, `${prefix}.checks`, showErrors)}</FieldError>
                      {caseItem.checks.some((check) =>
                        isImplicitWindowProtected(caseItem, check),
                      ) && (
                        <p className="text-xs text-muted-foreground">
                          旧版助手规则依赖隐式观察窗口保护；修改规则后会显式保留“依赖完整观察窗口”。
                        </p>
                      )}
                      {caseItem.checks.length === 0 && (
                        <p className="text-xs text-muted-foreground">还没有检查项。</p>
                      )}
                      {caseItem.checks.map((check, checkIndex) => {
                        const preview = describeCheckPreview(check, caseItem, selectedRow)
                        return (
                          <div
                            key={checkIndex}
                            className="flex flex-col gap-2 rounded-md border p-3"
                            data-invalid={
                              issueAt(issues, `${prefix}.checks.${checkIndex}`, showErrors)
                                ? true
                                : undefined
                            }
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div>
                                <p className="text-sm font-medium">{describeCheck(check, caseItem)}</p>
                                {preview && (
                                  <p className="text-xs text-muted-foreground">{preview}</p>
                                )}
                              </div>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() =>
                                  updateCase(caseIndex, {
                                    ...caseItem,
                                    checks: caseItem.checks.filter((_, i) => i !== checkIndex),
                                  })
                                }
                                aria-label={`删除用例 ${caseIndex + 1} 检查项 ${checkIndex + 1}`}
                              >
                                <Trash2Icon />
                              </Button>
                            </div>
                            <div>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() =>
                                  setOpenChecks((previous) => ({
                                    ...previous,
                                    [`${caseItem.id}:${checkIndex}`]: !previous[`${caseItem.id}:${checkIndex}`],
                                  }))
                                }
                              >
                                编辑检查项 {checkIndex + 1}
                              </Button>
                            </div>
                            {openChecks[`${caseItem.id}:${checkIndex}`] && (
                              <ExternalCheckEditor
                                check={check}
                                index={checkIndex}
                                caseIndex={caseIndex}
                                caseItem={caseItem}
                                row={selectedRow}
                                onChange={(next) =>
                                  updateCase(caseIndex, {
                                    ...caseItem,
                                    checks: caseItem.checks.map((item, i) =>
                                      i === checkIndex ? next : item,
                                    ),
                                  })
                                }
                                onRemove={() =>
                                  updateCase(caseIndex, {
                                    ...caseItem,
                                    checks: caseItem.checks.filter((_, i) => i !== checkIndex),
                                  })
                                }
                                issues={issues}
                                showErrors={showErrors}
                                idPrefix={`${prefix}.checks.${checkIndex}`}
                              />
                            )}
                          </div>
                        )
                      })}
                      <details className="rounded-md border p-3 text-xs">
                        <summary className="cursor-pointer font-medium">技术路径与类型</summary>
                        {sourceFieldColumns.length === 0 ? (
                          <p className="mt-2 text-muted-foreground">
                            还没有外部来源字段，请到高级编辑中添加来源与字段。
                          </p>
                        ) : (
                          <ul className="mt-2 flex flex-col gap-1 text-muted-foreground">
                            {sourceFieldColumns.map(({ source, field }, fieldIndex) => (
                              <li key={`${source.name}.${field.name}-${fieldIndex}`}>
                                {fieldLabel(field.name)}：
                                <span className="font-mono">
                                  facts.{source.name}.{field.name}
                                </span>
                                （{factTypeLabel(field.type)}）
                              </li>
                            ))}
                          </ul>
                        )}
                      </details>
                    </section>
                  )}

                  {!external && discoveryMode && (
                    <section className="flex flex-col gap-3">
                      <div>
                        <h4 className="text-sm font-medium">独立预期</h4>
                        <p className="text-xs text-muted-foreground">
                          读取到的文字必须等于你确认的独立期望；观察值仅供参考，不会自动成为预期。
                        </p>
                      </div>
                      <FieldError>{issueAt(issues, `${prefix}.checks`, showErrors)}</FieldError>
                      {caseItem.checks.length === 0 && (
                        <p className="text-xs text-muted-foreground">还没有检查项。</p>
                      )}
                      {caseItem.checks.map((check, checkIndex) => (
                        <div
                          key={checkIndex}
                          className="flex flex-col gap-2 rounded-md border p-3"
                          data-invalid={
                            issueAt(issues, `${prefix}.checks.${checkIndex}`, showErrors)
                              ? true
                              : undefined
                          }
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <p className="text-sm font-medium">{describeCheck(check, caseItem)}</p>
                            </div>
                            <div className="flex flex-wrap gap-1">
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() =>
                                  setOpenChecks((previous) => ({
                                    ...previous,
                                    [`${caseItem.id}:${checkIndex}`]:
                                      !previous[`${caseItem.id}:${checkIndex}`],
                                  }))
                                }
                              >
                                编辑检查项 {checkIndex + 1}
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() =>
                                  updateCase(caseIndex, {
                                    ...caseItem,
                                    checks: caseItem.checks.filter((_, i) => i !== checkIndex),
                                  })
                                }
                                aria-label={`删除用例 ${caseIndex + 1} 检查项 ${checkIndex + 1}`}
                              >
                                <Trash2Icon />
                              </Button>
                            </div>
                          </div>
                          {openChecks[`${caseItem.id}:${checkIndex}`] && (
                            <CheckEditor
                              check={check}
                              index={checkIndex}
                              caseIndex={caseIndex}
                              caseItem={caseItem}
                              onChange={(next) =>
                                updateCase(caseIndex, {
                                  ...caseItem,
                                  checks: caseItem.checks.map((item, i) =>
                                    i === checkIndex ? next : item,
                                  ),
                                })
                              }
                              onRemove={() =>
                                updateCase(caseIndex, {
                                  ...caseItem,
                                  checks: caseItem.checks.filter((_, i) => i !== checkIndex),
                                })
                              }
                              issues={issues}
                              showErrors={showErrors}
                              idPrefix={`${prefix}.checks.${checkIndex}`}
                              browserReadChecksOnly
                              showWindowOption={false}
                            />
                          )}
                        </div>
                      ))}
                    </section>
                  )}
                </>
              )}
            </div>
          )
        })}
      </section>

      {!discoveryMode && (
        <details className="rounded-md border p-3 text-xs">
          <summary className="cursor-pointer font-medium">完整定义（JSON）</summary>
          <pre className="mt-2 max-h-96 overflow-auto rounded-md bg-background p-3 font-mono text-[11px] leading-relaxed">
            {JSON.stringify(editorStateToDraftContent(state).spec, null, 2)}
          </pre>
        </details>
      )}
    </div>
  )
}
