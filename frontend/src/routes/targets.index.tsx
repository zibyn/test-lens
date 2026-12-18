import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { useMemo, useRef, useState, type FormEvent } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatMs } from '@/lib/format'
import { groupRevisions, latestRevOf } from '@/lib/revisions'

type SaveTarget = components['schemas']['SaveTarget']
type TargetRevision = components['schemas']['TargetRevision']

type FieldName = 'id' | 'name' | 'profile' | 'build'
type FieldErrors = Partial<Record<FieldName, string>>

const FIELD_ORDER: FieldName[] = ['id', 'name', 'profile', 'build']

const FIELD_INPUT_IDS: Record<FieldName, string> = {
  id: 'target-id',
  name: 'target-name',
  profile: 'target-profile',
  build: 'target-build',
}

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

const CONFLICT_MESSAGE = '目标定义已被更新，请确认最新列表后重新保存。'

export const Route = createFileRoute('/targets/')({ component: TargetsPage })

function TargetsPage() {
  const queryClient = useQueryClient()
  const formRef = useRef<HTMLFormElement>(null)
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [profile, setProfile] = useState('')
  const [build, setBuild] = useState('')
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [saved, setSaved] = useState<{ id: string; rev: number } | null>(null)

  const targets = useQuery({
    queryKey: ['targets'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/targets', { params: { query: { limit: 100 } } })),
  })

  const groups = useMemo(() => groupRevisions(targets.data?.items ?? []), [targets.data])
  const targetIds = [...groups.keys()]
  const latestRev = id.trim() ? latestRevOf(groups.get(id.trim()) ?? []) : null

  const saveTarget = useMutation({
    mutationFn: async (body: SaveTarget) =>
      unwrap(await api.POST('/api/v1/targets', { body })),
    onSuccess: async (ref) => {
      setSaved(ref)
      setFormError(null)
      setId(ref.id)
      await queryClient.invalidateQueries({ queryKey: ['targets'] })
    },
    onError: (error) => {
      setSaved(null)
      if (isApiError(error) && error.field === 'expected_rev') {
        setFormError(CONFLICT_MESSAGE)
        void queryClient.invalidateQueries({ queryKey: ['targets'] })
        return
      }
      setFormError(formatApiError(error))
    },
  })

  function clearFieldError(field: FieldName) {
    setFieldErrors((prev) => ({ ...prev, [field]: undefined }))
    setFormError(null)
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFormError(null)
    setSaved(null)

    const trimmedId = id.trim()
    const trimmedName = name.trim()
    const trimmedProfile = profile.trim()
    const trimmedBuild = build.trim()

    const errors: FieldErrors = {}
    if (!trimmedId) {
      errors.id = '请填写目标 ID'
    } else if (!ID_PATTERN.test(trimmedId)) {
      errors.id = '目标 ID 需以字母开头，仅包含字母、数字、下划线或短横线'
    }
    if (!trimmedName) {
      errors.name = '请填写名称'
    }
    if (!trimmedProfile) {
      errors.profile = '请填写 profile'
    }
    if (!trimmedBuild) {
      errors.build = '请填写 build'
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors)
      const firstInvalid = FIELD_ORDER.find((field) => errors[field])
      if (firstInvalid) {
        document.getElementById(FIELD_INPUT_IDS[firstInvalid])?.focus()
      }
      return
    }

    setFieldErrors({})
    saveTarget.mutate({
      id: trimmedId,
      expected_rev: latestRev ?? 0,
      spec: {
        name: trimmedName,
        profile: trimmedProfile,
        build: trimmedBuild,
      },
    })
  }

  function loadFromRevision(row: TargetRevision) {
    setId(row.id)
    setName(row.spec.name)
    setProfile(row.spec.profile)
    setBuild(row.spec.build)
    setFieldErrors({})
    setSaved(null)
    setFormError(null)
    saveTarget.reset()
    formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    document.getElementById('target-name')?.focus({ preventScroll: true })
  }

  const idDescription = id.trim()
    ? latestRev !== null
      ? `当前最新修订 v${latestRev}，保存后创建 v${latestRev + 1}`
      : '将创建新目标修订 v1'
    : '填写已有目标 ID 可追加修订，或填写新 ID 创建目标。'

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="目标"
        description="管理测试目标及其修订版本。每次保存都会追加一个不可变修订。"
      />

      <Card>
        <CardHeader>
          <CardTitle>追加目标修订</CardTitle>
          <CardDescription>填写目标信息并保存，将在当前最新修订基础上追加新版本。</CardDescription>
        </CardHeader>
        <CardContent>
          <form ref={formRef} onSubmit={handleSubmit} className="flex flex-col gap-4">
            <datalist id="target-ids">
              {targetIds.map((targetId) => (
                <option key={targetId} value={targetId} />
              ))}
            </datalist>
            <FieldGroup className="grid gap-4 sm:grid-cols-2">
              <Field data-invalid={fieldErrors.id ? true : undefined}>
                <FieldLabel htmlFor="target-id">目标 ID</FieldLabel>
                <Input
                  id="target-id"
                  list="target-ids"
                  value={id}
                  aria-invalid={fieldErrors.id ? true : undefined}
                  onChange={(event) => {
                    setId(event.target.value)
                    clearFieldError('id')
                  }}
                  placeholder="例如：checkout"
                  autoComplete="off"
                />
                <FieldDescription>{idDescription}</FieldDescription>
                <FieldError>{fieldErrors.id}</FieldError>
              </Field>
              <Field data-invalid={fieldErrors.name ? true : undefined}>
                <FieldLabel htmlFor="target-name">名称</FieldLabel>
                <Input
                  id="target-name"
                  value={name}
                  aria-invalid={fieldErrors.name ? true : undefined}
                  onChange={(event) => {
                    setName(event.target.value)
                    clearFieldError('name')
                  }}
                  placeholder="例如：收银台"
                  autoComplete="off"
                />
                <FieldError>{fieldErrors.name}</FieldError>
              </Field>
              <Field data-invalid={fieldErrors.profile ? true : undefined}>
                <FieldLabel htmlFor="target-profile">Profile</FieldLabel>
                <Input
                  id="target-profile"
                  value={profile}
                  aria-invalid={fieldErrors.profile ? true : undefined}
                  onChange={(event) => {
                    setProfile(event.target.value)
                    clearFieldError('profile')
                  }}
                  placeholder="例如：staging"
                  autoComplete="off"
                />
                <FieldError>{fieldErrors.profile}</FieldError>
              </Field>
              <Field className="sm:col-span-2" data-invalid={fieldErrors.build ? true : undefined}>
                <FieldLabel htmlFor="target-build">Build</FieldLabel>
                <Input
                  id="target-build"
                  value={build}
                  aria-invalid={fieldErrors.build ? true : undefined}
                  onChange={(event) => {
                    setBuild(event.target.value)
                    clearFieldError('build')
                  }}
                  placeholder="例如：2026.12.18-1"
                  autoComplete="off"
                />
                <FieldError>{fieldErrors.build}</FieldError>
              </Field>
            </FieldGroup>
            <div className="flex items-center gap-3">
              <Button type="submit" disabled={saveTarget.isPending}>
                {saveTarget.isPending && <Spinner data-icon="inline-start" />}
                {saveTarget.isPending ? '提交中…' : '保存修订'}
              </Button>
              {saved && (
                <span className="text-sm text-muted-foreground">
                  已保存{' '}
                  <span className="font-mono">
                    {saved.id}@{saved.rev}
                  </span>
                </span>
              )}
            </div>
          </form>
          {formError && (
            <ErrorAlert
              className="mt-3"
              action={
                formError === CONFLICT_MESSAGE ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void targets.refetch()}
                  >
                    刷新列表
                  </Button>
                ) : undefined
              }
            >
              {formError}
            </ErrorAlert>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>目标修订列表</CardTitle>
          <CardDescription>
            {targets.data ? `共 ${targets.data.total} 条修订` : '按创建时间倒序排列。'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {targets.isPending && <LoadingState />}
          {targets.isError && (
            <ErrorAlert
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void targets.refetch()}
                >
                  重试
                </Button>
              }
            >
              加载失败：{formatApiError(targets.error)}
            </ErrorAlert>
          )}
          {targets.data && targets.data.items.length === 0 && (
            <EmptyState
              title="还没有目标修订"
              description="填写上方表单创建第一个目标修订。"
            />
          )}
          {targets.data && targets.data.items.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>ID</TableHead>
                  <TableHead>修订</TableHead>
                  <TableHead>名称</TableHead>
                  <TableHead>Profile</TableHead>
                  <TableHead>Build</TableHead>
                  <TableHead>创建时间</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {targets.data.items.map((row) => (
                  <TableRow key={`${row.id}@${row.rev}`}>
                    <TableCell className="font-medium">{row.id}</TableCell>
                    <TableCell>
                      <Badge variant="outline">v{row.rev}</Badge>
                    </TableCell>
                    <TableCell>{row.spec.name}</TableCell>
                    <TableCell className="font-mono text-xs">{row.spec.profile}</TableCell>
                    <TableCell className="font-mono text-xs">{row.spec.build}</TableCell>
                    <TableCell className="text-muted-foreground">
                      {formatMs(row.created_ms)}
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => loadFromRevision(row)}
                      >
                        基于此修订
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
