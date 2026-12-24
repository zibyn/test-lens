import { PlusIcon, Trash2Icon } from 'lucide-react'
import { useMemo, useState, type FormEvent } from 'react'
import { formatApiError, isApiError } from '@/api/client'
import { ErrorAlert } from '@/components/feedback'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import {
  catalogTargetFormStateFromTarget,
  emptyCatalogTargetFormState,
  toCatalogTargetPayload,
  validateCatalogTargetForm,
  type CatalogTarget,
  type CatalogTargetCreate,
  type CatalogTargetFormState,
} from '@/lib/catalog-targets'

function SystemsField({
  values,
  onChange,
  error,
}: {
  values: string[]
  onChange: (values: string[]) => void
  error?: string
}) {
  return (
    <Field data-invalid={error ? true : undefined}>
      <FieldLabel>允许系统</FieldLabel>
      <FieldDescription>
        允许该构建核验查询的系统 ID 列表，至少填写一项。
      </FieldDescription>
      <div className="flex flex-col gap-2">
        {values.map((value, index) => (
          <div key={`system-${index}`} className="flex items-center gap-2">
            <Input
              aria-label={`允许系统 ${index + 1}`}
              value={value}
              placeholder="例如：portal"
              onChange={(event) =>
                onChange(
                  values.map((item, itemIndex) =>
                    itemIndex === index ? event.target.value : item,
                  ),
                )
              }
            />
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              aria-label={`删除允许系统 ${index + 1}`}
              onClick={() => onChange(values.filter((_, itemIndex) => itemIndex !== index))}
            >
              <Trash2Icon />
            </Button>
          </div>
        ))}
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onChange([...values, ''])}
          >
            <PlusIcon />
            添加允许系统
          </Button>
        </div>
      </div>
      <FieldError>{error}</FieldError>
    </Field>
  )
}

export interface CatalogTargetFormProps {
  mode: 'create' | 'edit'
  initial?: CatalogTarget
  pending: boolean
  error: unknown
  onCancel: () => void
  onSubmit: (payload: CatalogTargetCreate) => void
}

export function CatalogTargetForm({
  mode,
  initial,
  pending,
  error,
  onCancel,
  onSubmit,
}: CatalogTargetFormProps) {
  const [state, setState] = useState<CatalogTargetFormState>(() =>
    initial ? catalogTargetFormStateFromTarget(initial) : emptyCatalogTargetFormState(),
  )
  const [showErrors, setShowErrors] = useState(false)
  const issues = useMemo(() => validateCatalogTargetForm(state), [state])
  const serverError = error && isApiError(error) ? error : null
  const serverField = serverError?.field ?? null
  const serverMessage = serverError?.message

  function setValue<K extends keyof CatalogTargetFormState>(
    key: K,
    value: CatalogTargetFormState[K],
  ) {
    setState((prev) => ({ ...prev, [key]: value }))
  }

  function errorAt(field: string, includeChildren = false): string | undefined {
    if (showErrors) {
      const issue = issues.find(
        (item) =>
          item.field === field || (includeChildren && item.field.startsWith(`${field}.`)),
      )
      if (issue) return issue.message
    }
    if (
      serverField &&
      (serverField === field || (includeChildren && serverField.startsWith(`${field}.`)))
    ) {
      return serverMessage
    }
    return undefined
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setShowErrors(true)
    if (issues.length > 0) return
    onSubmit(toCatalogTargetPayload(state))
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-6" noValidate>
      <Card>
        <CardHeader>
          <CardTitle>
            {mode === 'create' ? '新增构建历史核验目标' : '编辑构建历史核验目标'}
          </CardTitle>
          <CardDescription>
            按平台侧构建 ID 维护核验服务根地址与允许查询的系统列表；保存后新请求立即生效。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field data-invalid={errorAt('build_id') ? true : undefined}>
                <FieldLabel htmlFor="catalog-build-id">构建 ID</FieldLabel>
                <Input
                  id="catalog-build-id"
                  value={state.build_id}
                  readOnly={mode === 'edit'}
                  aria-invalid={errorAt('build_id') ? true : undefined}
                  onChange={(event) => setValue('build_id', event.target.value)}
                  placeholder="例如：bld_001"
                  autoComplete="off"
                />
                <FieldDescription>
                  {mode === 'edit'
                    ? '构建 ID 创建后不可修改。'
                    : '以字母开头，只包含字母、数字、下划线或短横线。'}
                </FieldDescription>
                <FieldError>{errorAt('build_id')}</FieldError>
              </Field>
              <Field data-invalid={errorAt('base_url') ? true : undefined}>
                <FieldLabel htmlFor="catalog-base-url">服务根地址</FieldLabel>
                <Input
                  id="catalog-base-url"
                  value={state.base_url}
                  aria-invalid={errorAt('base_url') ? true : undefined}
                  onChange={(event) => setValue('base_url', event.target.value)}
                  placeholder="https://build.example.com"
                  autoComplete="off"
                />
                <FieldDescription>只填写协议与主机，不包含路径、查询参数或凭据。</FieldDescription>
                <FieldError>{errorAt('base_url')}</FieldError>
              </Field>
            </div>
            <SystemsField
              values={state.systems}
              onChange={(values) => setValue('systems', values)}
              error={errorAt('systems', true)}
            />
          </FieldGroup>
        </CardContent>
      </Card>

      {error != null && <ErrorAlert>保存失败：{formatApiError(error)}</ErrorAlert>}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={pending}>
          {pending && <Spinner data-icon="inline-start" />}
          {pending ? '保存中…' : mode === 'create' ? '创建目标' : '保存修改'}
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          取消
        </Button>
      </div>
    </form>
  )
}
