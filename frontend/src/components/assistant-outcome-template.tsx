import { PlusIcon, Trash2Icon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import {
  ASSISTANT_OUTCOME_CHECK_ACTUAL,
  ASSISTANT_OUTCOME_CHECK_ID,
  ASSISTANT_OUTCOME_CASE_NAME,
  ASSISTANT_OUTCOME_EXPECTED,
  newAssistantOutcomeSample,
  type AssistantOutcomeIssue,
  type AssistantOutcomeSample,
  type AssistantOutcomeTemplateState,
} from '@/lib/assistant-outcome-template'

function issueAt(
  issues: AssistantOutcomeIssue[],
  path: string,
  showErrors: boolean,
): string | undefined {
  if (!showErrors) return undefined
  return issues.find((issue) => issue.path === path)?.message
}

function SampleRow({
  sample,
  index,
  onChange,
  onRemove,
  error,
}: {
  sample: AssistantOutcomeSample
  index: number
  onChange: (next: AssistantOutcomeSample) => void
  onRemove: () => void
  error?: string
}) {
  return (
    <tr className="border-t">
      <td className="px-2 py-2 align-top">
        <span className="font-mono text-xs text-muted-foreground">{sample.id}</span>
      </td>
      <td className="min-w-56 px-2 py-2 align-top">
        <Input
          aria-label={`样例 ${index + 1} 业务对象`}
          value={sample.object}
          onChange={(event) => onChange({ ...sample, object: event.target.value })}
          autoComplete="off"
          aria-invalid={error ? true : undefined}
          className="h-8"
          placeholder="例如：研究任务-甲"
        />
        {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
      </td>
      <td className="px-2 py-2 align-top text-xs text-muted-foreground">导入时填写</td>
      <td className="px-2 py-2 align-top text-xs text-muted-foreground">导入时填写</td>
      <td className="whitespace-nowrap px-2 py-2 align-top text-xs">
        恰好 1 条
        <span className="block text-muted-foreground">失败时阻断发布检查</span>
      </td>
      <td className="px-2 py-2 text-right align-top">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`删除样例 ${index + 1}`}
          onClick={onRemove}
        >
          <Trash2Icon />
        </Button>
      </td>
    </tr>
  )
}

export function AssistantOutcomeTemplateEditor({
  state,
  onChange,
  issues,
  showErrors,
  idPrefix = 'assistant-outcome',
}: {
  state: AssistantOutcomeTemplateState
  onChange: (next: AssistantOutcomeTemplateState) => void
  issues: AssistantOutcomeIssue[]
  showErrors: boolean
  idPrefix?: string
}) {
  function updateSample(index: number, next: AssistantOutcomeSample) {
    onChange({
      ...state,
      samples: state.samples.map((sample, i) => (i === index ? next : sample)),
    })
  }

  function removeSample(index: number) {
    onChange({ ...state, samples: state.samples.filter((_, i) => i !== index) })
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

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium">业务对象与样例</h3>
            <p className="text-xs text-muted-foreground">
              每行填写一个具体业务对象。样例编号自动生成并保持稳定；助手是否声称创建和业务创建数量在导入评测时填写，模板不会预填成功事实。
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() =>
              onChange({ ...state, samples: [...state.samples, newAssistantOutcomeSample(state.samples)] })
            }
          >
            <PlusIcon />
            添加样例
          </Button>
        </div>
        <FieldError>{issueAt(issues, 'samples', showErrors)}</FieldError>
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-medium">
                <th className="px-2 py-2">样例编号</th>
                <th className="px-2 py-2">业务对象</th>
                <th className="px-2 py-2">助手是否声称创建</th>
                <th className="px-2 py-2">业务创建数量</th>
                <th className="px-2 py-2">关键检查</th>
                <th className="px-2 py-2" />
              </tr>
            </thead>
            <tbody>
              {state.samples.map((sample, index) => (
                <SampleRow
                  key={`${sample.id}-${index}`}
                  sample={sample}
                  index={index}
                  onChange={(next) => updateSample(index, next)}
                  onRemove={() => removeSample(index)}
                  error={
                    issueAt(issues, `samples.${index}.object`, showErrors) ??
                    issueAt(issues, `samples.${index}.id`, showErrors)
                  }
                />
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="flex flex-col gap-2 rounded-lg border bg-muted/20 p-4 text-sm">
        <h3 className="font-medium">固定证据来源与关键检查</h3>
        <p className="text-xs text-muted-foreground">
          用例“{ASSISTANT_OUTCOME_CASE_NAME}”固定使用以下两类外部证据来源：
        </p>
        <ul className="list-disc pl-5 text-xs text-muted-foreground">
          <li>
            <span className="font-mono">assistant.claim_created</span>（是/否）：助手答复是否声称创建。
          </li>
          <li>
            <span className="font-mono">business.issued_count</span>（整数）：完整观察窗口内独立业务记录的实际创建数量。
          </li>
        </ul>
        <p className="text-xs">
          关键检查项 <span className="font-mono">{ASSISTANT_OUTCOME_CHECK_ID}</span>：
          <span className="font-mono">{ASSISTANT_OUTCOME_CHECK_ACTUAL}</span> 等于{' '}
          {ASSISTANT_OUTCOME_EXPECTED}（恰好 1 条），依赖完整观察窗口，失败时阻断发布检查。
        </p>
        <FieldDescription>
          实际创建数量只在导入评测时填写，模板只固定业务对象、证据来源、窗口依赖和预期，不会预填成功或失败事实。观察窗口是否完整由采集方在导入证据时声明，未声明不会当作完整。
        </FieldDescription>
      </section>
    </div>
  )
}
