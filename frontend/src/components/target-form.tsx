import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { PlusIcon, Trash2Icon } from 'lucide-react'
import { useMemo, useState, type FormEvent } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import { CopyButton } from '@/components/copy-button'
import { ErrorAlert } from '@/components/feedback'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Spinner } from '@/components/ui/spinner'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  emptyTargetFormState,
  targetFormStateFromConfig,
  toTargetConfig,
  validateTargetForm,
  type LoginMode,
  type TargetConfig,
  type TargetFormState,
  type TargetRequestRuleForm,
} from '@/lib/target-form'

export interface TargetFormProps {
  mode: 'create' | 'edit'
  initial?: TargetConfig
  systemId?: string
  pending: boolean
  error: unknown
  onSubmit: (config: TargetConfig) => void
}

function StringListField({
  label,
  description,
  itemLabel,
  values,
  placeholder,
  addLabel,
  onChange,
  error,
}: {
  label: string
  description?: string
  itemLabel: string
  values: string[]
  placeholder?: string
  addLabel: string
  onChange: (values: string[]) => void
  error?: string
}) {
  return (
    <Field data-invalid={error ? true : undefined}>
      <FieldLabel>{label}</FieldLabel>
      {description && <FieldDescription>{description}</FieldDescription>}
      <div className="flex flex-col gap-2">
        {values.map((value, index) => (
          <div key={`${label}-${index}`} className="flex items-center gap-2">
            <Input
              aria-label={`${itemLabel} ${index + 1}`}
              value={value}
              placeholder={placeholder}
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
              aria-label={`删除${itemLabel} ${index + 1}`}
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
            {addLabel}
          </Button>
        </div>
      </div>
      <FieldError>{error}</FieldError>
    </Field>
  )
}

function RequestRuleList({
  rules,
  onChange,
  error,
}: {
  rules: TargetRequestRuleForm[]
  onChange: (rules: TargetRequestRuleForm[]) => void
  error?: string
}) {
  return (
    <Field data-invalid={error ? true : undefined}>
      <FieldLabel>允许请求</FieldLabel>
      <FieldDescription>
        自动登录需要在登录过程中放行的请求方法与路径前缀，例如 POST 与 /api/login。
      </FieldDescription>
      <div className="flex flex-col gap-2">
        {rules.map((rule, index) => (
          <div key={`request-rule-${index}`} className="grid gap-2 sm:grid-cols-[8rem_1fr_auto]">
            <Input
              aria-label={`允许请求 ${index + 1} 方法`}
              value={rule.method}
              placeholder="POST"
              onChange={(event) =>
                onChange(
                  rules.map((item, itemIndex) =>
                    itemIndex === index ? { ...item, method: event.target.value } : item,
                  ),
                )
              }
            />
            <Input
              aria-label={`允许请求 ${index + 1} 路径`}
              value={rule.path}
              placeholder="/api/login"
              onChange={(event) =>
                onChange(
                  rules.map((item, itemIndex) =>
                    itemIndex === index ? { ...item, path: event.target.value } : item,
                  ),
                )
              }
            />
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              aria-label={`删除允许请求 ${index + 1}`}
              onClick={() => onChange(rules.filter((_, itemIndex) => itemIndex !== index))}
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
            onClick={() => onChange([...rules, { method: 'POST', path: '' }])}
          >
            <PlusIcon />
            添加允许请求
          </Button>
        </div>
      </div>
      <FieldError>{error}</FieldError>
    </Field>
  )
}

export function TargetForm({
  mode,
  initial,
  systemId,
  pending,
  error,
  onSubmit,
}: TargetFormProps) {
  const lockedSystemId = mode === 'edit' ? (initial?.system_id ?? '') : (systemId ?? '')
  const [state, setState] = useState<TargetFormState>(() =>
    initial
      ? targetFormStateFromConfig(initial)
      : emptyTargetFormState(systemId ?? ''),
  )
  const [showErrors, setShowErrors] = useState(false)

  const systemsQuery = useQuery({
    queryKey: ['systems'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/systems', { params: { query: { limit: 100 } } })),
  })
  const systems = systemsQuery.data?.items ?? []
  const selectedSystem = systems.find((item) => item.id === state.system_id) ?? null
  const ownerSystemId = lockedSystemId || state.system_id.trim()

  const credentialsQuery = useQuery({
    queryKey: ['browser-login-credentials'],
    queryFn: async () => unwrap(await api.GET('/api/v1/browser-login-credentials')),
    enabled: state.login_mode === 'auto',
  })
  const credentials = credentialsQuery.data?.items ?? []

  const issues = useMemo(
    () =>
      validateTargetForm(state, {
        system_ids: systemsQuery.isSuccess
          ? new Set((systemsQuery.data?.items ?? []).map((item) => item.id))
          : null,
        credential_ids: credentialsQuery.isSuccess
          ? new Set((credentialsQuery.data?.items ?? []).map((item) => item.id))
          : null,
      }),
    [
      state,
      systemsQuery.isSuccess,
      systemsQuery.data,
      credentialsQuery.isSuccess,
      credentialsQuery.data,
    ],
  )
  const serverError = error && isApiError(error) ? error : null
  const serverField = serverError?.field ?? null
  const serverMessage = serverError?.message

  function setValue<K extends keyof TargetFormState>(key: K, value: TargetFormState[K]) {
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
    onSubmit(toTargetConfig(state))
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-6" noValidate>
      <Card>
        <CardHeader>
          <CardTitle>基本信息</CardTitle>
          <CardDescription>
            访问入口属于被测对象，同一被测对象可配置多个入口。入口地址与授权来源决定可访问范围；入口编号由平台自动生成，创建后不可修改。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field data-invalid={errorAt('name') ? true : undefined}>
                <FieldLabel htmlFor="target-name">访问入口名称</FieldLabel>
                <Input
                  id="target-name"
                  value={state.name}
                  aria-invalid={errorAt('name') ? true : undefined}
                  onChange={(event) => setValue('name', event.target.value)}
                  placeholder="例如：测试站"
                  autoComplete="off"
                />
                <FieldError>{errorAt('name')}</FieldError>
              </Field>
              {mode === 'edit' && (
                <Field data-invalid={errorAt('id') ? true : undefined}>
                  <FieldLabel htmlFor="target-id">入口编号</FieldLabel>
                  <div className="flex items-center gap-2">
                    <Input
                      id="target-id"
                      value={state.id}
                      readOnly
                      disabled
                      className="font-mono text-xs"
                    />
                    <CopyButton value={state.id} label="复制入口编号" />
                  </div>
                  <FieldDescription>平台自动生成，创建后不可修改。</FieldDescription>
                  <FieldError>{errorAt('id')}</FieldError>
                </Field>
              )}
            </div>
            <Field data-invalid={errorAt('entry_url') ? true : undefined}>
              <FieldLabel htmlFor="target-entry-url">入口地址</FieldLabel>
              <Input
                id="target-entry-url"
                value={state.entry_url}
                aria-invalid={errorAt('entry_url') ? true : undefined}
                onChange={(event) => setValue('entry_url', event.target.value)}
                placeholder="https://example.com/app/"
                autoComplete="off"
              />
              <FieldDescription>入口地址所在来源会自动加入授权来源。</FieldDescription>
              <FieldError>{errorAt('entry_url')}</FieldError>
            </Field>
            <StringListField
              label="授权来源"
              description="允许该访问入口与登录流程访问的来源，只填写协议与主机。"
              itemLabel="授权来源"
              values={state.allowed_origins}
              placeholder="https://www.example.com"
              addLabel="添加授权来源"
              onChange={(values) => setValue('allowed_origins', values)}
              error={errorAt('allowed_origins', true)}
            />
            <StringListField
              label="依赖来源"
              description="允许加载的静态资源等第三方来源，只填写协议与主机。"
              itemLabel="依赖来源"
              values={state.dependency_origins}
              placeholder="https://cdn.example.com"
              addLabel="添加依赖来源"
              onChange={(values) => setValue('dependency_origins', values)}
              error={errorAt('dependency_origins', true)}
            />
            <Field data-invalid={errorAt('system_id') ? true : undefined}>
              <FieldLabel htmlFor="target-system-id">所属被测对象</FieldLabel>
              <NativeSelect
                id="target-system-id"
                className="w-full"
                value={state.system_id}
                disabled={systemsQuery.isPending || lockedSystemId !== ''}
                aria-invalid={errorAt('system_id') ? true : undefined}
                onChange={(event) => setValue('system_id', event.target.value)}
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
                {state.system_id &&
                  !systems.some((item) => item.id === state.system_id) && (
                    <NativeSelectOption value={state.system_id}>
                      {systemsQuery.isPending
                        ? `${state.system_id}（加载中…）`
                        : systemsQuery.isError
                          ? `${state.system_id}（加载失败，保留原关联）`
                          : `已失效：${state.system_id}`}
                    </NativeSelectOption>
                  )}
                {systems.map((item) => (
                  <NativeSelectOption key={item.id} value={item.id}>
                    {item.name}（{item.id}）
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <FieldDescription>
                {lockedSystemId
                  ? selectedSystem
                    ? `访问入口固定属于被测对象「${selectedSystem.name}」；同一被测对象可配置多个访问入口。`
                    : '访问入口固定属于创建时选择的被测对象。'
                  : '访问入口必须归属于一个被测对象；同一被测对象可配置多个访问入口。'}
              </FieldDescription>
              {systemsQuery.isError && (
                <FieldDescription>加载被测对象失败，保留原选择。</FieldDescription>
              )}
              <FieldError>{errorAt('system_id')}</FieldError>
            </Field>
          </FieldGroup>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>登录策略</CardTitle>
          <CardDescription>
            免登录访问入口无需配置登录规则；手动或自动登录必须说明登录页路径或页面选择器。
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <div className="flex flex-col gap-2">
            <span className="text-sm font-medium">登录模式</span>
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              value={state.login_mode}
              onValueChange={(value) => {
                if (!value) return
                setValue('login_mode', value as LoginMode)
              }}
              aria-label="登录模式"
            >
              <ToggleGroupItem value="none">免登录</ToggleGroupItem>
              <ToggleGroupItem value="manual">手动登录</ToggleGroupItem>
              <ToggleGroupItem value="auto">自动登录</ToggleGroupItem>
            </ToggleGroup>
            <FieldError>{errorAt('login')}</FieldError>
          </div>

          {state.login_mode !== 'none' && (
            <FieldGroup>
              <StringListField
                label="登录页路径"
                description="登录页的站内路径，支持精确路径或 /* 前缀；路径与选择器至少填写一项。"
                itemLabel="登录页路径"
                values={state.page_paths}
                placeholder="/login 或 /app/*"
                addLabel="添加登录页路径"
                onChange={(values) => setValue('page_paths', values)}
                error={errorAt('login.page_paths', true)}
              />
              <StringListField
                label="登录页选择器"
                description="用于识别登录页面的 CSS 选择器。"
                itemLabel="登录页选择器"
                values={state.page_selectors}
                placeholder="#login-form"
                addLabel="添加登录页选择器"
                onChange={(values) => setValue('page_selectors', values)}
                error={errorAt('login.page_selectors', true)}
              />
              <StringListField
                label="登录允许来源"
                description="登录流程允许访问的来源，必须在访问入口授权来源或依赖来源内；留空则沿用入口授权来源。"
                itemLabel="登录允许来源"
                values={state.login_allowed_origins}
                placeholder="https://auth.example.com"
                addLabel="添加登录允许来源"
                onChange={(values) => setValue('login_allowed_origins', values)}
                error={errorAt('login.allowed_origins', true)}
              />
              <RequestRuleList
                rules={state.allowed_requests}
                onChange={(rules) => setValue('allowed_requests', rules)}
                error={errorAt('login.allowed_requests', true)}
              />

              <section className="flex flex-col gap-3">
                <div className="flex flex-col gap-1">
                  <h3 className="text-sm font-medium">身份核验</h3>
                  <p className="text-xs text-muted-foreground">
                    登录完成后读取账号（以及可选的项目空间）文本进行核验。
                  </p>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field data-invalid={errorAt('login.identity.account_selector') ? true : undefined}>
                    <FieldLabel htmlFor="target-identity-account-selector">
                      账号核验选择器
                    </FieldLabel>
                    <Input
                      id="target-identity-account-selector"
                      value={state.account_selector}
                      aria-invalid={
                        errorAt('login.identity.account_selector') ? true : undefined
                      }
                      onChange={(event) => setValue('account_selector', event.target.value)}
                      placeholder='[data-testid="account"]'
                      autoComplete="off"
                    />
                    <FieldError>{errorAt('login.identity.account_selector')}</FieldError>
                  </Field>
                  <Field data-invalid={errorAt('login.identity.account') ? true : undefined}>
                    <FieldLabel htmlFor="target-identity-account">账号核验文本</FieldLabel>
                    <Input
                      id="target-identity-account"
                      value={state.account}
                      aria-invalid={errorAt('login.identity.account') ? true : undefined}
                      onChange={(event) => setValue('account', event.target.value)}
                      placeholder="例如：demo-user"
                      autoComplete="off"
                    />
                    <FieldError>{errorAt('login.identity.account')}</FieldError>
                  </Field>
                  <Field
                    data-invalid={
                      errorAt('login.identity.workspace_selector') ||
                      errorAt('login.identity')
                        ? true
                        : undefined
                    }
                  >
                    <FieldLabel htmlFor="target-identity-workspace-selector">
                      项目空间核验选择器
                    </FieldLabel>
                    <Input
                      id="target-identity-workspace-selector"
                      value={state.workspace_selector}
                      onChange={(event) =>
                        setValue('workspace_selector', event.target.value)
                      }
                      placeholder="可选，例如：.workspace"
                      autoComplete="off"
                    />
                    <FieldError>
                      {errorAt('login.identity.workspace_selector')}
                    </FieldError>
                  </Field>
                  <Field
                    data-invalid={
                      errorAt('login.identity.workspace') || errorAt('login.identity')
                        ? true
                        : undefined
                    }
                  >
                    <FieldLabel htmlFor="target-identity-workspace">
                      项目空间核验文本
                    </FieldLabel>
                    <Input
                      id="target-identity-workspace"
                      value={state.workspace}
                      onChange={(event) => setValue('workspace', event.target.value)}
                      placeholder="可选，例如：默认空间"
                      autoComplete="off"
                    />
                    <FieldError>{errorAt('login.identity.workspace')}</FieldError>
                  </Field>
                </div>
                <FieldError>{errorAt('login.identity')}</FieldError>
              </section>

              {state.login_mode === 'auto' && (
                <section className="flex flex-col gap-3">
                  <div className="flex flex-col gap-1">
                    <h3 className="text-sm font-medium">自动登录</h3>
                    <p className="text-xs text-muted-foreground">
                      凭据明文由管理员在凭据管理中单独维护，这里只选择已有凭据。
                    </p>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field data-invalid={errorAt('login.auto.credential_ref') ? true : undefined}>
                      <FieldLabel htmlFor="target-auto-credential-ref">自动登录凭据</FieldLabel>
                      <NativeSelect
                        id="target-auto-credential-ref"
                        className="w-full"
                        value={state.credential_ref}
                        disabled={credentialsQuery.isPending}
                        aria-invalid={errorAt('login.auto.credential_ref') ? true : undefined}
                        onChange={(event) => setValue('credential_ref', event.target.value)}
                      >
                        <NativeSelectOption value="">
                          {credentialsQuery.isPending
                            ? '加载中…'
                            : credentialsQuery.isError
                              ? '加载失败'
                              : credentials.length === 0
                                ? '暂无可选自动登录凭据'
                                : '请选择自动登录凭据'}
                        </NativeSelectOption>
                        {state.credential_ref &&
                          !credentials.some((item) => item.id === state.credential_ref) && (
                            <NativeSelectOption value={state.credential_ref}>
                              {credentialsQuery.isPending
                                ? `${state.credential_ref}（加载中…）`
                                : credentialsQuery.isError
                                  ? `${state.credential_ref}（加载失败，保留原选择）`
                                  : `已失效：${state.credential_ref}`}
                            </NativeSelectOption>
                          )}
                        {credentials.map((item) => (
                          <NativeSelectOption key={item.id} value={item.id}>
                            {item.username}（{item.id}）
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      <FieldDescription>
                        在这里选择{' '}
                        <Link to="/targets/credentials">自动登录凭据</Link>{' '}
                        中已维护的凭据；列表为空时请先创建凭据。
                      </FieldDescription>
                      {credentialsQuery.isError && (
                        <FieldDescription>加载自动登录凭据失败，保留原关联。</FieldDescription>
                      )}
                      <FieldError>{errorAt('login.auto.credential_ref')}</FieldError>
                    </Field>
                    <Field
                      data-invalid={errorAt('login.auto.username_selector') ? true : undefined}
                    >
                      <FieldLabel htmlFor="target-auto-username-selector">
                        用户名选择器
                      </FieldLabel>
                      <Input
                        id="target-auto-username-selector"
                        value={state.username_selector}
                        aria-invalid={
                          errorAt('login.auto.username_selector') ? true : undefined
                        }
                        onChange={(event) => setValue('username_selector', event.target.value)}
                        placeholder="#username"
                        autoComplete="off"
                      />
                      <FieldError>{errorAt('login.auto.username_selector')}</FieldError>
                    </Field>
                    <Field
                      data-invalid={errorAt('login.auto.password_selector') ? true : undefined}
                    >
                      <FieldLabel htmlFor="target-auto-password-selector">
                        密码选择器
                      </FieldLabel>
                      <Input
                        id="target-auto-password-selector"
                        value={state.password_selector}
                        aria-invalid={
                          errorAt('login.auto.password_selector') ? true : undefined
                        }
                        onChange={(event) => setValue('password_selector', event.target.value)}
                        placeholder="#password"
                        autoComplete="off"
                      />
                      <FieldError>{errorAt('login.auto.password_selector')}</FieldError>
                    </Field>
                    <Field
                      data-invalid={errorAt('login.auto.submit_selector') ? true : undefined}
                    >
                      <FieldLabel htmlFor="target-auto-submit-selector">
                        提交按钮选择器
                      </FieldLabel>
                      <Input
                        id="target-auto-submit-selector"
                        value={state.submit_selector}
                        aria-invalid={
                          errorAt('login.auto.submit_selector') ? true : undefined
                        }
                        onChange={(event) => setValue('submit_selector', event.target.value)}
                        placeholder="button[type=submit]"
                        autoComplete="off"
                      />
                      <FieldError>{errorAt('login.auto.submit_selector')}</FieldError>
                    </Field>
                    <Field data-invalid={errorAt('login.auto.success_path') ? true : undefined}>
                      <FieldLabel htmlFor="target-auto-success-path">成功路径</FieldLabel>
                      <Input
                        id="target-auto-success-path"
                        value={state.success_path}
                        aria-invalid={errorAt('login.auto.success_path') ? true : undefined}
                        onChange={(event) => setValue('success_path', event.target.value)}
                        placeholder="可选，例如：/dashboard"
                        autoComplete="off"
                      />
                      <FieldError>{errorAt('login.auto.success_path')}</FieldError>
                    </Field>
                    <Field data-invalid={errorAt('login.auto.timeout_ms') ? true : undefined}>
                      <FieldLabel htmlFor="target-auto-timeout-ms">超时（毫秒）</FieldLabel>
                      <Input
                        id="target-auto-timeout-ms"
                        value={state.timeout_ms}
                        inputMode="numeric"
                        aria-invalid={errorAt('login.auto.timeout_ms') ? true : undefined}
                        onChange={(event) => setValue('timeout_ms', event.target.value)}
                        placeholder="15000"
                        autoComplete="off"
                      />
                      <FieldDescription>1000 到 60000 之间的整数。</FieldDescription>
                      <FieldError>{errorAt('login.auto.timeout_ms')}</FieldError>
                    </Field>
                  </div>
                  <FieldError>{errorAt('login.auto')}</FieldError>
                </section>
              )}
            </FieldGroup>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>采集配置</CardTitle>
          <CardDescription>限制截图采集区域，并遮罩敏感信息；关闭则不配置采集规则。</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <label className="flex w-fit items-center gap-2 text-sm">
            <Checkbox
              aria-label="启用采集配置"
              checked={state.capture_enabled}
              onCheckedChange={(checked) => setValue('capture_enabled', checked === true)}
            />
            启用采集配置
          </label>
          {state.capture_enabled && (
            <FieldGroup>
              <Field data-invalid={errorAt('capture.region') ? true : undefined}>
                <FieldLabel htmlFor="target-capture-region">可采集区域</FieldLabel>
                <Input
                  id="target-capture-region"
                  value={state.capture_region}
                  aria-invalid={errorAt('capture.region') ? true : undefined}
                  onChange={(event) => setValue('capture_region', event.target.value)}
                  placeholder="例如：main"
                  autoComplete="off"
                />
                <FieldDescription>CSS 选择器，指定截图采集的页面区域。</FieldDescription>
                <FieldError>{errorAt('capture.region')}</FieldError>
              </Field>
              <StringListField
                label="采集遮罩选择器"
                description="截图中需要打码遮罩的 CSS 选择器。"
                itemLabel="采集遮罩选择器"
                values={state.mask_selectors}
                placeholder=".secret"
                addLabel="添加遮罩选择器"
                onChange={(values) => setValue('mask_selectors', values)}
                error={errorAt('capture.mask_selectors', true)}
              />
              <StringListField
                label="敏感页面选择器"
                description="包含敏感信息、默认不进入采集内容的 CSS 选择器。"
                itemLabel="敏感页面选择器"
                values={state.sensitive_page_selectors}
                placeholder=".token"
                addLabel="添加敏感页面选择器"
                onChange={(values) => setValue('sensitive_page_selectors', values)}
                error={errorAt('capture.sensitive_page_selectors', true)}
              />
            </FieldGroup>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>重置与清理钩子</CardTitle>
          <CardDescription>
            可选；两项需同时配置或同时留空，地址来源必须在访问入口授权来源内。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup className="grid gap-4 sm:grid-cols-2">
            <Field data-invalid={errorAt('reset_url') ? true : undefined}>
              <FieldLabel htmlFor="target-reset-url">重置地址</FieldLabel>
              <Input
                id="target-reset-url"
                value={state.reset_url}
                aria-invalid={errorAt('reset_url') ? true : undefined}
                onChange={(event) => setValue('reset_url', event.target.value)}
                placeholder="可选，例如：https://example.com/reset"
                autoComplete="off"
              />
              <FieldError>{errorAt('reset_url')}</FieldError>
            </Field>
            <Field data-invalid={errorAt('cleanup_url') ? true : undefined}>
              <FieldLabel htmlFor="target-cleanup-url">清理地址</FieldLabel>
              <Input
                id="target-cleanup-url"
                value={state.cleanup_url}
                aria-invalid={errorAt('cleanup_url') ? true : undefined}
                onChange={(event) => setValue('cleanup_url', event.target.value)}
                placeholder="可选，例如：https://example.com/cleanup"
                autoComplete="off"
              />
              <FieldError>{errorAt('cleanup_url')}</FieldError>
            </Field>
          </FieldGroup>
        </CardContent>
      </Card>

      {error != null && <ErrorAlert>保存失败：{formatApiError(error)}</ErrorAlert>}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={pending}>
          {pending && <Spinner data-icon="inline-start" />}
          {pending ? '保存中…' : mode === 'create' ? '创建访问入口' : '保存修改'}
        </Button>
        <Button type="button" variant="outline" asChild>
          {ownerSystemId ? (
            <Link to="/systems/$systemId" params={{ systemId: ownerSystemId }}>
              取消
            </Link>
          ) : (
            <Link to="/systems">取消</Link>
          )}
        </Button>
      </div>
    </form>
  )
}
