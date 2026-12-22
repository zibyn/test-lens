import { useQueryClient } from '@tanstack/react-query'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useState, type FormEvent } from 'react'
import { api, clearClientSession, formatApiError, setCsrfToken, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { ErrorAlert } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'

type Session = components['schemas']['Session']

export const Route = createFileRoute('/login')({ component: LoginPage })

function LoginPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [usernameError, setUsernameError] = useState<string | null>(null)
  const [passwordError, setPasswordError] = useState<string | null>(null)
  const [loginError, setLoginError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmed = username.trim()
    const nextUsernameError = trimmed ? null : '请填写用户名'
    const nextPasswordError = password ? null : '请填写密码'
    setUsernameError(nextUsernameError)
    setPasswordError(nextPasswordError)
    if (nextUsernameError || nextPasswordError) return
    setPending(true)
    setLoginError(null)
    try {
      const session = await unwrap(
        await api.POST('/api/v1/session', {
          body: { username: trimmed, password, client: 'web' },
        }),
      )
      clearClientSession()
      setCsrfToken(session.csrf_token ?? null)
      queryClient.clear()
      queryClient.setQueryData<Session | null>(['session'], session)
      setPassword('')
      await navigate({ to: '/' })
    } catch (error) {
      setLoginError(formatApiError(error))
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-6">
      <PageHeader title="登录见微" description="使用管理员分配的个人账号登录，只查看本人获准访问的站点和记录。" />
      <Card>
        <CardHeader>
          <CardTitle>个人账号</CardTitle>
          <CardDescription>没有公开注册入口；如需账号或重置密码，请联系部署管理员。</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <FieldGroup>
              <Field data-invalid={usernameError ? true : undefined}>
                <FieldLabel htmlFor="login-username">用户名</FieldLabel>
                <Input
                  id="login-username"
                  value={username}
                  autoComplete="username"
                  aria-invalid={usernameError ? true : undefined}
                  onChange={(event) => {
                    setUsername(event.target.value)
                    setUsernameError(null)
                    setLoginError(null)
                  }}
                />
                <FieldError>{usernameError}</FieldError>
              </Field>
              <Field data-invalid={passwordError ? true : undefined}>
                <FieldLabel htmlFor="login-password">密码</FieldLabel>
                <Input
                  id="login-password"
                  type="password"
                  value={password}
                  autoComplete="current-password"
                  aria-invalid={passwordError ? true : undefined}
                  onChange={(event) => {
                    setPassword(event.target.value)
                    setPasswordError(null)
                    setLoginError(null)
                  }}
                />
                <FieldError>{passwordError}</FieldError>
              </Field>
            </FieldGroup>
            {loginError && <ErrorAlert>登录失败：{loginError}</ErrorAlert>}
            <div>
              <Button type="submit" disabled={pending}>
                {pending && <Spinner />}
                登录
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
