import { PlusIcon, Trash2Icon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import {
  COLUMN_TYPE_OPTIONS,
  HOSTED_ROLE_OPTIONS,
  OPS,
  columnLabel,
  describeCheck,
  describeStep,
  emptyArg,
  getOp,
  newEditorCase,
  newEditorCheck,
  newEditorRow,
  newEditorStep,
  renameColumnInCase,
  type ColumnType,
  type EditorArgValue,
  type EditorCase,
  type EditorCheck,
  type EditorColumn,
  type EditorIssue,
  type EditorLocator,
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

function ArgField({
  label,
  controlLabel,
  type,
  value,
  columns,
  onChange,
  error,
  idPrefix,
}: {
  label: string
  controlLabel: string
  type: ColumnType
  value: EditorArgValue
  columns: EditorColumn[]
  onChange: (next: EditorArgValue) => void
  error?: string
  idPrefix: string
}) {
  const matchingColumns = columns.filter((column) => column.type === type)
  const sourceId = `${idPrefix}-source`
  const literalId = `${idPrefix}-literal`
  const rowId = `${idPrefix}-row`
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
        />
      )}
      <FieldError>{error}</FieldError>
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
}) {
  const op = getOp(step.uses)
  const basePath = idPrefix
  const stepPrefix = `用例 ${caseIndex + 1} 第 ${index + 1} 步`
  const labelFor = (key: string) => `${stepPrefix}${key}`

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
          <Field data-invalid={issueAt(issues, `${basePath}.id`, showErrors) ? true : undefined}>
            <FieldLabel htmlFor={`${basePath}-id`}>步骤 ID</FieldLabel>
            <Input
              id={`${basePath}-id`}
              aria-label={labelFor('ID')}
              value={step.id}
              onChange={(event) => onChange({ ...step, id: event.target.value })}
              autoComplete="off"
              className="w-40"
            />
          </Field>
          <Field data-invalid={issueAt(issues, `${basePath}.uses`, showErrors) ? true : undefined}>
            <FieldLabel htmlFor={`${basePath}-uses`}>动作</FieldLabel>
            <NativeSelect
              id={`${basePath}-uses`}
              aria-label={labelFor('动作')}
              value={step.uses}
              onChange={(event) => changeOp(event.target.value)}
            >
              {OPS.map((item) => (
                <NativeSelectOption key={item.uses} value={item.uses}>
                  {item.label}（{item.uses}）
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
          <Field>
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
}) {
  const options: { value: string; label: string; type: ColumnType | 'scalar' | 'json' }[] = []
  for (const step of caseItem.steps) {
    const op = getOp(step.uses)
    for (const output of op?.outputs ?? []) {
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
    onChange({
      ...check,
      op: value,
      ...(value !== 'eq'
        ? { expectedType: 'int' as const, expectedLiteral: '0', expectedSource: 'literal' as const }
        : {}),
    })
  }

  return (
    <div className="flex flex-col gap-3 rounded-lg border p-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid flex-1 gap-3 sm:grid-cols-2">
          <Field data-invalid={issueAt(issues, `${idPrefix}.id`, showErrors) ? true : undefined}>
            <FieldLabel htmlFor={`${idPrefix}-id`}>检查 ID</FieldLabel>
            <Input
              id={`${idPrefix}-id`}
              aria-label={label('ID')}
              value={check.id}
              onChange={(event) => onChange({ ...check, id: event.target.value })}
              autoComplete="off"
            />
          </Field>
          <Field>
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
              <NativeSelectOption value="eq">等于</NativeSelectOption>
              <NativeSelectOption value="gte">大于等于</NativeSelectOption>
              <NativeSelectOption value="lte">小于等于</NativeSelectOption>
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
}: {
  caseItem: EditorCase
  caseIndex: number
  onChange: (next: EditorCase) => void
  onRemove: () => void
  canRemove: boolean
  issues: EditorIssue[]
  showErrors: boolean
  idPrefix: string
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
    let updated =
      next.key === caseItem.columns[index]?.key
        ? caseItem
        : renameColumnInCase(caseItem, index, next.key)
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

  function updateRow(index: number, patch: { id?: string; values?: Record<string, string> }) {
    onChange({
      ...caseItem,
      rows: caseItem.rows.map((row, i) =>
        i === index ? { ...row, ...patch, values: patch.values ?? row.values } : row,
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
    const firstStep = caseItem.steps[0]
    const uses = firstStep?.uses ?? 'browser.open@1'
    const check = newEditorCheck(uses, firstStep?.id ?? '', nextId(
      'check',
      caseItem.checks.map((item) => item.id),
    ))
    onChange({ ...caseItem, checks: [...caseItem.checks, check] })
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
          data-invalid={
            issueAt(issues, `${casePath}.id`, showErrors) ? true : undefined
          }
        >
          <FieldLabel htmlFor={`${idPrefix}-case-${caseIndex}-id`}>用例 ID</FieldLabel>
          <Input
            id={`${idPrefix}-case-${caseIndex}-id`}
            aria-label={`用例 ${caseIndex + 1} ID`}
            value={caseItem.id}
            aria-invalid={issueAt(issues, `${casePath}.id`, showErrors) ? true : undefined}
            onChange={(event) => onChange({ ...caseItem, id: event.target.value })}
            autoComplete="off"
          />
          <FieldError>{issueAt(issues, `${casePath}.id`, showErrors)}</FieldError>
        </Field>
        <Field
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
                <th className="min-w-36 px-2 py-2 text-left align-bottom text-xs font-medium">
                  样例 ID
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
                  <td className="px-2 py-2">
                    <Input
                      aria-label={`用例 ${caseIndex + 1} 第 ${rowIndex + 1} 个样例 ID`}
                      value={row.id}
                      onChange={(event) => updateRow(rowIndex, { id: event.target.value })}
                      autoComplete="off"
                      className="h-8 font-mono text-xs"
                      aria-invalid={
                        issueAt(issues, `${casePath}.rows.${rowIndex}.id`, showErrors)
                          ? true
                          : undefined
                      }
                    />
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
                      <td key={column.key} className="px-2 py-2">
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
          />
        ))}
      </section>

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h4 className="text-sm font-medium">检查项</h4>
            <p className="text-xs text-muted-foreground">
              读取步骤输出并与固定值或样例字段比较；不满足时该样例判为失败。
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
        {caseItem.checks.map((check, checkIndex) => (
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
          />
        ))}
      </section>

    </div>
  )
}

export function SuiteEditor({
  state,
  onChange,
  issues,
  showErrors,
  idPrefix = 'suite-editor',
}: {
  state: SuiteEditorState
  onChange: (next: SuiteEditorState) => void
  issues: EditorIssue[]
  showErrors: boolean
  idPrefix?: string
}) {
  function updateCase(index: number, next: EditorCase) {
    onChange({
      ...state,
      cases: state.cases.map((caseItem, i) => (i === index ? next : caseItem)),
    })
  }

  function addCase() {
    onChange({ ...state, cases: [...state.cases, newEditorCase(state.cases)] })
  }

  function removeCase(index: number) {
    onChange({ ...state, cases: state.cases.filter((_, i) => i !== index) })
  }

  return (
    <div className="flex flex-col gap-6">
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
            onChange={(event) => onChange({ ...state, goal: event.target.value })}
            autoComplete="off"
          />
          <FieldError>{issueAt(issues, 'goal', showErrors)}</FieldError>
        </Field>
      </FieldGroup>

      <section className="flex flex-col gap-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium">用例</h3>
            <p className="text-xs text-muted-foreground">
              一个测试集可以包含多个用例；每个用例有自己的输入列、样例、执行步骤和检查项。
            </p>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={addCase}>
            <PlusIcon />
            添加用例
          </Button>
        </div>
        <FieldError>{issueAt(issues, 'cases', showErrors)}</FieldError>
        {state.cases.map((caseItem, caseIndex) => (
          <CaseEditor
            key={caseIndex}
            caseItem={caseItem}
            caseIndex={caseIndex}
            onChange={(next) => updateCase(caseIndex, next)}
            onRemove={() => removeCase(caseIndex)}
            canRemove={state.cases.length > 1}
            issues={issues}
            showErrors={showErrors}
            idPrefix={idPrefix}
          />
        ))}
      </section>

      <section className="flex flex-col gap-3">
        <div>
          <h3 className="text-sm font-medium">发布预览</h3>
          <p className="text-xs text-muted-foreground">
            发布后按下面的定义执行和判定；修改上方任意内容后预览会同步更新。
          </p>
        </div>
        {state.cases.length === 0 ? (
          <p className="text-sm text-muted-foreground">还没有用例。</p>
        ) : (
          <div className="flex flex-col gap-4 rounded-lg border bg-muted/20 p-4">
            {state.cases.map((caseItem, caseIndex) => (
              <div key={caseIndex} className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline">用例 {caseIndex + 1}</Badge>
                  <span className="text-sm font-medium">
                    {caseItem.name || '（未填写用例名称）'}
                  </span>
                  <span className="font-mono text-xs text-muted-foreground">{caseItem.id}</span>
                </div>
                {caseItem.rows.length > 0 && caseItem.columns.length > 0 && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-left text-muted-foreground">
                          <th className="pr-3 py-1 font-normal">样例</th>
                          {caseItem.columns.map((column) => (
                            <th key={column.key} className="pr-3 py-1 font-normal">
                              {columnLabel(column.key)}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {caseItem.rows.map((row, rowIndex) => (
                          <tr key={rowIndex} className="border-t">
                            <td className="pr-3 py-1 font-mono">{row.id || '（样例 ID）'}</td>
                            {caseItem.columns.map((column) => (
                              <td key={column.key} className="pr-3 py-1 font-mono">
                                {row.values[column.key] ?? ''}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <ol className="list-decimal pl-5 text-xs text-muted-foreground">
                  {caseItem.steps.map((step, stepIndex) => (
                    <li key={stepIndex}>
                      <span className="font-mono">{step.id || '（步骤 ID）'}</span>：
                      {describeStep(step)}
                    </li>
                  ))}
                </ol>
                <ul className="list-disc pl-5 text-xs text-muted-foreground">
                  {caseItem.checks.map((check, checkIndex) => (
                    <li key={checkIndex}>{describeCheck(check, caseItem)}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
