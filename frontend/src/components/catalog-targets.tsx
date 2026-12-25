import { useQuery } from '@tanstack/react-query'
import { PlusIcon, Trash2Icon } from 'lucide-react'
import { useMemo, useState, type FormEvent } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import { CopyButton } from '@/components/copy-button'
import { ErrorAlert } from '@/components/feedback'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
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
        允许该构建核验查询的系统编号列表，至少填写一项。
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
  const [systemId, setSystemId] = useState('')
  const [showErrors, setShowErrors] = useState(false)

  const systemsQuery = useQuery({
    queryKey: ['systems'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/systems', { params: { query: { limit: 100 } } })),
    enabled: mode === 'create',
  })
  const systems = systemsQuery.data?.items ?? []
  const selectedSystem = systems.find((item) => item.id === systemId) ?? null

  const buildsQuery = useQuery({
    queryKey: ['systems', systemId, 'builds'],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/systems/{system_id}/builds', {
          params: { path: { system_id: systemId }, query: { limit: 100 } },
        }),
      ),
    enabled: mode === 'create' && systemId !== '' && selectedSystem !== null,
  })
  const builds = buildsQuery.data?.items ?? []

  const issues = useMemo(() => {
    const base = validateCatalogTargetForm(state)
    if (
      mode === 'create' &&
      state.build_id.trim() &&
      buildsQuery.isSuccess &&
      !(buildsQuery.data?.items ?? []).some((item) => item.id === state.build_id)
    ) {
      base.push({
        field: 'build_id',
        message: '所选被测版本已不存在，请重新选择',
      })
    }
    return base
  }, [state, mode, buildsQuery.isSuccess, buildsQuery.data])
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
            为已登记的被测版本维护核验服务根地址与允许查询的系统编号列表；保存后新请求立即生效。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup>
            <div className="grid gap-4 sm:grid-cols-2">
              {mode === 'create' ? (
                <>
                  <Field>
                    <FieldLabel htmlFor="catalog-system-id">被测对象</FieldLabel>
                    <NativeSelect
                      id="catalog-system-id"
                      className="w-full"
                      value={systemId}
                      disabled={systemsQuery.isPending}
                      onChange={(event) => {
                        setSystemId(event.target.value)
                        setValue('build_id', '')
                      }}
                    >
                      <NativeSelectOption value="">
                        {systemsQuery.isPending
                          ? '加载中…'
                          : systemsQuery.isError
                            ? '加载失败'
                            : systems.length === 0
                              ? '暂无可选被测对象'
                              : '请选择被测对象'}
                      </NativeSelectOption>
                      {systems.map((item) => (
                        <NativeSelectOption key={item.id} value={item.id}>
                          {item.name}（{item.id}）
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    <FieldDescription>选择该核验目标对应的被测对象。</FieldDescription>
                  </Field>
                  <Field data-invalid={errorAt('build_id') ? true : undefined}>
                    <FieldLabel htmlFor="catalog-build-id">被测版本</FieldLabel>
                    <NativeSelect
                      id="catalog-build-id"
                      className="w-full"
                      value={state.build_id}
                      disabled={!systemId || selectedSystem === null}
                      aria-invalid={errorAt('build_id') ? true : undefined}
                      onChange={(event) => setValue('build_id', event.target.value)}
                    >
                      <NativeSelectOption value="">
                        {!systemId
                          ? '请先选择被测对象'
                          : buildsQuery.isPending
                            ? '加载中…'
                            : buildsQuery.isError
                              ? '加载失败'
                              : builds.length === 0
                                ? '暂无可选被测版本'
                                : '请选择被测版本'}
                      </NativeSelectOption>
                      {state.build_id &&
                        selectedSystem !== null &&
                        !builds.some((item) => item.id === state.build_id) && (
                          <NativeSelectOption value={state.build_id}>
                            {buildsQuery.isPending
                              ? `${state.build_id}（加载中…）`
                              : buildsQuery.isError
                                ? `${state.build_id}（加载失败，保留原选择）`
                                : `已失效：${state.build_id}`}
                          </NativeSelectOption>
                        )}
                      {builds.map((item) => (
                        <NativeSelectOption key={item.id} value={item.id}>
                          {item.build}
                          {item.commit ? ` · ${item.commit}` : ''}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    <FieldDescription>
                      选择该被测对象下已登记的版本；同一版本只能配置一个核验目标。
                    </FieldDescription>
                    <FieldError>{errorAt('build_id')}</FieldError>
                  </Field>
                </>
              ) : (
                <Field data-invalid={errorAt('build_id') ? true : undefined}>
                  <FieldLabel htmlFor="catalog-build-id">被测版本编号</FieldLabel>
                  <div className="flex items-center gap-2">
                    <Input
                      id="catalog-build-id"
                      value={state.build_id}
                      readOnly
                      disabled
                      className="font-mono text-xs"
                    />
                    <CopyButton value={state.build_id} label="复制被测版本编号" />
                  </div>
                  <FieldDescription>创建后不可修改。</FieldDescription>
                  <FieldError>{errorAt('build_id')}</FieldError>
                </Field>
              )}
              <Field
                className={mode === 'create' ? 'sm:col-span-2' : undefined}
                data-invalid={errorAt('base_url') ? true : undefined}
              >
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
