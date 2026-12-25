import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { useState, type FormEvent } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { SystemAccessEntries } from '@/components/system-access-entries'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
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
import { Textarea } from '@/components/ui/textarea'
import { formatMs } from '@/lib/format'

type BuildCreate = components['schemas']['BuildCreate']
type SystemItem = components['schemas']['System']

export const Route = createFileRoute('/systems/$systemId')({ component: SystemDetailRoute })

function SystemDetailRoute() {
  const { systemId } = Route.useParams()
  return <SystemDetailPage key={systemId} systemId={systemId} />
}

function SystemDetailPage({ systemId }: { systemId: string }) {
  const queryClient = useQueryClient()
  const [build, setBuild] = useState('')
  const [commit, setCommit] = useState('')
  const [buildError, setBuildError] = useState<string | null>(null)

  const systemQuery = useQuery({
    queryKey: ['systems', systemId],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/systems/{system_id}', { params: { path: { system_id: systemId } } }),
      ),
    retry: false,
  })

  const buildsQuery = useQuery({
    queryKey: ['systems', systemId, 'builds'],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/systems/{system_id}/builds', {
          params: { path: { system_id: systemId }, query: { limit: 100 } },
        }),
      ),
  })

  const createBuild = useMutation({
    mutationFn: async (body: BuildCreate) =>
      unwrap(
        await api.POST('/api/v1/systems/{system_id}/builds', {
          params: { path: { system_id: systemId } },
          body,
        }),
      ),
    onSuccess: async () => {
      setBuild('')
      setCommit('')
      setBuildError(null)
      await queryClient.invalidateQueries({ queryKey: ['systems', systemId, 'builds'] })
    },
    onError: (error) => setBuildError(formatApiError(error)),
  })

  function handleBuildSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!build.trim()) {
      setBuildError('请填写被测版本号')
      return
    }
    const trimmedCommit = commit.trim()
    createBuild.mutate({
      build: build.trim(),
      commit: trimmedCommit ? trimmedCommit : null,
    })
  }

  const system = systemQuery.data
  const builds = buildsQuery.data

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={system ? system.name : '被测对象'}
        description={
          <span className="inline-flex items-center gap-2">
            <span className="font-mono text-xs">{systemId}</span>
            {system && <span>创建于 {formatMs(system.created_ms)}</span>}
          </span>
        }
        actions={
          <Button variant="outline" asChild>
            <Link to="/systems">返回被测对象列表</Link>
          </Button>
        }
      />

      {systemQuery.isPending && <LoadingState />}
      {systemQuery.isError && (
        <ErrorAlert
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void systemQuery.refetch()}
            >
              重试
            </Button>
          }
        >
          加载失败：{formatApiError(systemQuery.error)}
        </ErrorAlert>
      )}

      {system && (
        <>
          <SystemInfoCard key={system.id} system={system} />

          <SystemAccessEntries systemId={system.id} />

          <Card>
            <CardHeader>
              <CardTitle>登记被测版本</CardTitle>
              <CardDescription>
                被测版本创建后不可修改；同一被测对象下被测版本号唯一。
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleBuildSubmit} className="flex flex-col gap-4">
                <FieldGroup className="grid gap-4 sm:grid-cols-2">
                  <Field>
                    <FieldLabel htmlFor="build-name">被测版本号</FieldLabel>
                    <Input
                      id="build-name"
                      value={build}
                      onChange={(event) => {
                        setBuild(event.target.value)
                        setBuildError(null)
                      }}
                      placeholder="例如：v2 或 CI 版本号"
                      autoComplete="off"
                    />
                    <FieldDescription>业务可读的被测版本标识，例如 v1、v2。</FieldDescription>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="build-commit">Commit（可选）</FieldLabel>
                    <Input
                      id="build-commit"
                      value={commit}
                      onChange={(event) => {
                        setCommit(event.target.value)
                        setBuildError(null)
                      }}
                      placeholder="例如：a1b2c3d"
                      autoComplete="off"
                    />
                  </Field>
                </FieldGroup>
                <div>
                  <Button type="submit" disabled={createBuild.isPending}>
                    {createBuild.isPending && <Spinner data-icon="inline-start" />}
                    {createBuild.isPending ? '登记中…' : '登记被测版本'}
                  </Button>
                </div>
              </form>
              {buildError && <ErrorAlert className="mt-3">{buildError}</ErrorAlert>}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>被测版本历史</CardTitle>
              <CardDescription>
                {builds ? `共 ${builds.total} 个不可变被测版本` : '按登记时间倒序排列。'}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {buildsQuery.isPending && <LoadingState />}
              {buildsQuery.isError && (
                <ErrorAlert
                  action={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void buildsQuery.refetch()}
                    >
                      重试
                    </Button>
                  }
                >
                  加载失败：{formatApiError(buildsQuery.error)}
                </ErrorAlert>
              )}
              {builds && builds.items.length === 0 && (
                <EmptyState
                  title="还没有被测版本"
                  description="登记第一个被测版本后，才能为这个被测对象开始测试。"
                />
              )}
              {builds && builds.items.length > 0 && (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>被测版本号</TableHead>
                      <TableHead>Commit</TableHead>
                      <TableHead>被测版本编号</TableHead>
                      <TableHead>登记时间</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {builds.items.map((item) => (
                      <TableRow key={item.id}>
                        <TableCell className="font-medium">{item.build}</TableCell>
                        <TableCell className="font-mono text-xs">{item.commit ?? '—'}</TableCell>
                        <TableCell className="font-mono text-xs text-muted-foreground">
                          {item.id}
                        </TableCell>
                        <TableCell className="text-muted-foreground">
                          {formatMs(item.created_ms)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}

function SystemInfoCard({ system }: { system: SystemItem }) {
  const queryClient = useQueryClient()
  const [name, setName] = useState(system.name)
  const [description, setDescription] = useState(system.description)
  const [infoError, setInfoError] = useState<string | null>(null)

  const updateSystem = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.PATCH('/api/v1/systems/{system_id}', {
          params: { path: { system_id: system.id } },
          body: { name: name.trim(), description: description.trim() },
        }),
      ),
    onSuccess: async () => {
      setInfoError(null)
      await queryClient.invalidateQueries({ queryKey: ['systems'] })
    },
    onError: (error) => setInfoError(formatApiError(error)),
  })

  function handleInfoSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!name.trim()) {
      setInfoError('请填写名称')
      return
    }
    updateSystem.mutate()
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>被测对象信息</CardTitle>
        <CardDescription>编号由平台自动生成且不可修改，名称与描述可随时更新。</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleInfoSubmit} className="flex flex-col gap-4">
          <FieldGroup className="grid gap-4 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="system-detail-id">被测对象编号</FieldLabel>
              <div className="flex items-center gap-2">
                <Input
                  id="system-detail-id"
                  value={system.id}
                  readOnly
                  disabled
                  className="font-mono text-xs"
                />
                <CopyButton value={system.id} label="复制被测对象编号" />
              </div>
            </Field>
            <Field>
              <FieldLabel htmlFor="system-detail-name">名称</FieldLabel>
              <Input
                id="system-detail-name"
                value={name}
                onChange={(event) => {
                  setName(event.target.value)
                  setInfoError(null)
                }}
              />
            </Field>
            <Field className="sm:col-span-2">
              <FieldLabel htmlFor="system-detail-description">描述</FieldLabel>
              <Textarea
                id="system-detail-description"
                value={description}
                onChange={(event) => {
                  setDescription(event.target.value)
                  setInfoError(null)
                }}
                className="min-h-20 resize-y"
              />
            </Field>
          </FieldGroup>
          <div>
            <Button type="submit" disabled={updateSystem.isPending}>
              {updateSystem.isPending && <Spinner data-icon="inline-start" />}
              {updateSystem.isPending ? '保存中…' : '保存信息'}
            </Button>
          </div>
        </form>
        {infoError && <ErrorAlert className="mt-3">{infoError}</ErrorAlert>}
      </CardContent>
    </Card>
  )
}
