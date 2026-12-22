import { PlusIcon, Trash2Icon } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { EmptyState, ErrorAlert } from '@/components/feedback'
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  CHECKLIST_EVIDENCE,
  CHECKLIST_EXAMPLE,
  suggestSampleId,
  type ChecklistSample,
  type ChecklistTemplateState,
  type ChecklistValidation,
} from '@/lib/checklist-template'
import { formatMs } from '@/lib/format'

function display(value: string, fallback = '（待填写）') {
  return value.trim() || fallback
}

export function ChecklistEvidenceNote() {
  return (
    <Alert>
      <AlertTitle>填写示例与证据来源</AlertTitle>
      <AlertDescription>
        <p>
          示例：在系统 <span className="font-mono">{CHECKLIST_EXAMPLE.systemId}</span>{' '}
          查编号 <span className="font-mono">{CHECKLIST_EXAMPLE.buildId}</span>，期望版本号{' '}
          <span className="font-mono">{CHECKLIST_EXAMPLE.expectedBuild}</span>。
        </p>
        <p>{CHECKLIST_EVIDENCE}</p>
      </AlertDescription>
    </Alert>
  )
}

export function ChecklistPreview({ state }: { state: ChecklistTemplateState }) {
  if (state.samples.length === 0) {
    return (
      <EmptyState
        compact
        title="还没有样例"
        description="添加至少一个样例后，这里会逐行展示期望以及失败、缺证的含义。"
      />
    )
  }
  return (
    <div className="@container">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>样例行</TableHead>
            <TableHead>在什么系统查 / 查哪个编号</TableHead>
            <TableHead>期望的版本号</TableHead>
            <TableHead>通过</TableHead>
            <TableHead>失败</TableHead>
            <TableHead>缺证</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {state.samples.map((sample, index) => {
            const id = display(sample.id, '（待填写行 ID）')
            const systemId = display(sample.systemId)
            const buildId = display(sample.buildId)
            const expected = display(sample.expectedBuild, '期望版本')
            return (
              <TableRow key={index}>
                <TableCell className="font-mono text-xs">{id}</TableCell>
                <TableCell className="whitespace-normal text-xs">
                  系统 <span className="font-mono">{systemId}</span>
                  <br />
                  编号 <span className="font-mono">{buildId}</span>
                </TableCell>
                <TableCell className="whitespace-normal font-mono text-xs">
                  {sample.expectedBuild.trim() || '（待填写）'}
                </TableCell>
                <TableCell className="whitespace-normal text-xs">
                  找到编号且登记版本为 <span className="font-mono">{expected}</span>
                </TableCell>
                <TableCell className="whitespace-normal text-xs">
                  完整查询后未找到编号，或登记版本不是{' '}
                  <span className="font-mono">{expected}</span>
                </TableCell>
                <TableCell className="whitespace-normal text-xs text-muted-foreground">
                  超时、无权限、未查完或数据不一致时记为未知，不会当作不存在
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </div>
  )
}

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
            <TableHead>样例行 ID</TableHead>
            <TableHead>在什么系统查</TableHead>
            <TableHead>查哪个编号</TableHead>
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

function parseNumber(index: number, idPrefix: string) {
  return `${idPrefix}-sample-${index}`
}

export function ChecklistTemplateEditor({
  state,
  onChange,
  validation,
  showErrors,
  idPrefix = 'checklist',
}: {
  state: ChecklistTemplateState
  onChange: (next: ChecklistTemplateState) => void
  validation: ChecklistValidation
  showErrors: boolean
  idPrefix?: string
}) {
  function updateSample(index: number, patch: Partial<ChecklistSample>) {
    onChange({
      ...state,
      samples: state.samples.map((sample, sampleIndex) =>
        sampleIndex === index ? { ...sample, ...patch } : sample,
      ),
    })
  }

  function addSample() {
    onChange({
      ...state,
      samples: [
        ...state.samples,
        { id: suggestSampleId(state.samples), systemId: '', buildId: '', expectedBuild: '' },
      ],
    })
  }

  function removeSample(index: number) {
    onChange({ ...state, samples: state.samples.filter((_, sampleIndex) => sampleIndex !== index) })
  }

  return (
    <div className="flex flex-col gap-5">
      <ChecklistEvidenceNote />

      <FieldGroup className="grid gap-4 sm:grid-cols-2">
        <Field data-invalid={showErrors && validation.name ? true : undefined}>
          <FieldLabel htmlFor={`${idPrefix}-name`}>清单名称</FieldLabel>
          <Input
            id={`${idPrefix}-name`}
            value={state.name}
            aria-invalid={showErrors && validation.name ? true : undefined}
            onChange={(event) => onChange({ ...state, name: event.target.value })}
            autoComplete="off"
          />
          <FieldError>{showErrors ? validation.name : undefined}</FieldError>
        </Field>
        <Field data-invalid={showErrors && validation.goal ? true : undefined}>
          <FieldLabel htmlFor={`${idPrefix}-goal`}>清单目标</FieldLabel>
          <Input
            id={`${idPrefix}-goal`}
            value={state.goal}
            aria-invalid={showErrors && validation.goal ? true : undefined}
            onChange={(event) => onChange({ ...state, goal: event.target.value })}
            autoComplete="off"
          />
          <FieldError>{showErrors ? validation.goal : undefined}</FieldError>
        </Field>
      </FieldGroup>

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium">样例记录</h3>
            <p className="text-xs text-muted-foreground">
              每行是一个已登记在目标系统里的构建样例，按系统、编号核对期望版本。添加样例时自动建议合法行 ID，删除其他行不会改动既有行 ID。
            </p>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={addSample}>
            <PlusIcon />
            添加样例
          </Button>
        </div>
        {showErrors && validation.samples && <FieldError>{validation.samples}</FieldError>}
        {state.samples.length === 0 ? (
          <p className="text-sm text-muted-foreground">请添加至少一个样例。</p>
        ) : (
          <div className="flex flex-col gap-3">
            {state.samples.map((sample, index) => {
              const errors = validation.rows[index] ?? {}
              return (
                <div key={index} className="flex flex-col gap-3 rounded-lg border p-3">
                  <div className="flex flex-wrap items-end gap-3">
                    <Field
                      className="min-w-40 flex-1"
                      data-invalid={showErrors && errors.id ? true : undefined}
                    >
                      <FieldLabel htmlFor={parseNumber(index, `${idPrefix}-id`)}>
                        样例行 ID
                      </FieldLabel>
                      <Input
                        id={parseNumber(index, `${idPrefix}-id`)}
                        value={sample.id}
                        aria-invalid={showErrors && errors.id ? true : undefined}
                        onChange={(event) => updateSample(index, { id: event.target.value })}
                        autoComplete="off"
                      />
                      <FieldError>{showErrors ? errors.id : undefined}</FieldError>
                    </Field>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`删除样例 ${index + 1}`}
                      onClick={() => removeSample(index)}
                    >
                      <Trash2Icon />
                      删除样例
                    </Button>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <Field data-invalid={showErrors && errors.systemId ? true : undefined}>
                      <FieldLabel htmlFor={parseNumber(index, `${idPrefix}-system`)}>
                        在什么系统查（系统 ID）
                      </FieldLabel>
                      <Input
                        id={parseNumber(index, `${idPrefix}-system`)}
                        value={sample.systemId}
                        placeholder={CHECKLIST_EXAMPLE.systemId}
                        aria-invalid={showErrors && errors.systemId ? true : undefined}
                        onChange={(event) =>
                          updateSample(index, { systemId: event.target.value })
                        }
                        autoComplete="off"
                      />
                      <FieldError>{showErrors ? errors.systemId : undefined}</FieldError>
                    </Field>
                    <Field data-invalid={showErrors && errors.buildId ? true : undefined}>
                      <FieldLabel htmlFor={parseNumber(index, `${idPrefix}-build`)}>
                        查哪个编号（构建 ID）
                      </FieldLabel>
                      <Input
                        id={parseNumber(index, `${idPrefix}-build`)}
                        value={sample.buildId}
                        placeholder={CHECKLIST_EXAMPLE.buildId}
                        aria-invalid={showErrors && errors.buildId ? true : undefined}
                        onChange={(event) => updateSample(index, { buildId: event.target.value })}
                        autoComplete="off"
                      />
                      <FieldError>{showErrors ? errors.buildId : undefined}</FieldError>
                    </Field>
                    <Field
                      data-invalid={showErrors && errors.expectedBuild ? true : undefined}
                    >
                      <FieldLabel htmlFor={parseNumber(index, `${idPrefix}-expected`)}>
                        期望的版本号
                      </FieldLabel>
                      <Input
                        id={parseNumber(index, `${idPrefix}-expected`)}
                        value={sample.expectedBuild}
                        placeholder={CHECKLIST_EXAMPLE.expectedBuild}
                        aria-invalid={showErrors && errors.expectedBuild ? true : undefined}
                        onChange={(event) =>
                          updateSample(index, { expectedBuild: event.target.value })
                        }
                        autoComplete="off"
                      />
                      <FieldError>{showErrors ? errors.expectedBuild : undefined}</FieldError>
                    </Field>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <div>
          <h3 className="text-sm font-medium">发布预览</h3>
          <p className="text-xs text-muted-foreground">
            逐行核对期望和失败、缺证的含义；修改样例或期望后预览同步更新。
          </p>
        </div>
        <ChecklistPreview state={state} />
      </section>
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
