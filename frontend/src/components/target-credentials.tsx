import { useMemo, useState, type FormEvent } from 'react'
import { formatApiError, isApiError } from '@/api/client'
import { ErrorAlert } from '@/components/feedback'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import {
  credentialFormStateFromCredential,
  emptyCredentialFormState,
  toCredentialPayload,
  validateCredentialForm,
  type BrowserLoginCredential,
  type BrowserLoginCredentialCreate,
  type BrowserLoginCredentialUpdate,
  type CredentialFormState,
} from '@/lib/target-credentials'

export type CredentialFormProps =
  | {
      mode: 'create'
      initial?: undefined
      pending: boolean
      error: unknown
      onCancel: () => void
      onSubmit: (payload: BrowserLoginCredentialCreate) => void
    }
  | {
      mode: 'edit'
      initial: BrowserLoginCredential
      pending: boolean
      error: unknown
      onCancel: () => void
      onSubmit: (payload: BrowserLoginCredentialUpdate) => void
    }

export function CredentialForm(props: CredentialFormProps) {
  const { mode, initial, pending, error, onCancel } = props
  const [state, setState] = useState<CredentialFormState>(() =>
    initial ? credentialFormStateFromCredential(initial) : emptyCredentialFormState(),
  )
  const [showErrors, setShowErrors] = useState(false)
  const issues = useMemo(() => validateCredentialForm(state, mode), [state, mode])
  const serverError = error && isApiError(error) ? error : null
  const serverField = serverError?.field ?? null
  const serverMessage = serverError?.message

  function setValue<K extends keyof CredentialFormState>(
    key: K,
    value: CredentialFormState[K],
  ) {
    setState((prev) => ({ ...prev, [key]: value }))
  }

  function errorAt(field: string): string | undefined {
    if (showErrors) {
      const issue = issues.find((item) => item.field === field)
      if (issue) return issue.message
    }
    if (serverField === field) return serverMessage
    return undefined
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setShowErrors(true)
    if (issues.length > 0) return
    if (props.mode === 'create') {
      props.onSubmit(toCredentialPayload(state, 'create'))
    } else {
      props.onSubmit(toCredentialPayload(state, 'edit'))
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-6" noValidate>
      <Card>
        <CardHeader>
          <CardTitle>{mode === 'create' ? '新增自动登录凭据' : '编辑自动登录凭据'}</CardTitle>
          <CardDescription>
            密码只写入不回显；编辑时密码留空表示保持原密码不变。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field data-invalid={errorAt('id') ? true : undefined}>
                <FieldLabel htmlFor="credential-id">凭据引用</FieldLabel>
                <Input
                  id="credential-id"
                  value={state.id}
                  readOnly={mode === 'edit'}
                  aria-invalid={errorAt('id') ? true : undefined}
                  onChange={(event) => setValue('id', event.target.value)}
                  placeholder="例如：portal-default"
                  autoComplete="off"
                />
                <FieldDescription>
                  {mode === 'edit'
                    ? '凭据引用创建后不可修改。'
                    : '以字母开头，只包含字母、数字、下划线或短横线。'}
                </FieldDescription>
                <FieldError>{errorAt('id')}</FieldError>
              </Field>
              <Field data-invalid={errorAt('username') ? true : undefined}>
                <FieldLabel htmlFor="credential-username">账号</FieldLabel>
                <Input
                  id="credential-username"
                  value={state.username}
                  aria-invalid={errorAt('username') ? true : undefined}
                  onChange={(event) => setValue('username', event.target.value)}
                  placeholder="例如：demo-user"
                  autoComplete="off"
                />
                <FieldError>{errorAt('username')}</FieldError>
              </Field>
            </div>
            <Field data-invalid={errorAt('password') ? true : undefined}>
              <FieldLabel htmlFor="credential-password">密码</FieldLabel>
              <Input
                id="credential-password"
                type="password"
                value={state.password}
                aria-invalid={errorAt('password') ? true : undefined}
                onChange={(event) => setValue('password', event.target.value)}
                placeholder={
                  mode === 'edit' ? '留空表示不修改原密码' : '输入自动登录密码'
                }
                autoComplete="new-password"
              />
              <FieldDescription>
                {mode === 'edit'
                  ? '留空表示不修改原密码；填写新密码将覆盖已保存的密码。'
                  : '密码加密保存，保存后不会在任何列表中显示。'}
              </FieldDescription>
              <FieldError>{errorAt('password')}</FieldError>
            </Field>
          </FieldGroup>
        </CardContent>
      </Card>

      {error != null && <ErrorAlert>保存失败：{formatApiError(error)}</ErrorAlert>}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={pending}>
          {pending && <Spinner data-icon="inline-start" />}
          {pending ? '保存中…' : mode === 'create' ? '创建凭据' : '保存修改'}
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          取消
        </Button>
      </div>
    </form>
  )
}
