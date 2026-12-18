import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { useState, type FormEvent } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatMs } from '@/lib/format'

type SaveTarget = components['schemas']['SaveTarget']
type TargetRevision = components['schemas']['TargetRevision']

export const Route = createFileRoute('/targets/')({ component: TargetsPage })

function TargetsPage() {
  const queryClient = useQueryClient()
  const [id, setId] = useState('')
  const [expectedRev, setExpectedRev] = useState('0')
  const [name, setName] = useState('')
  const [profile, setProfile] = useState('')
  const [build, setBuild] = useState('')
  const [formError, setFormError] = useState<string | null>(null)
  const [saved, setSaved] = useState<{ id: string; rev: number } | null>(null)

  const targets = useQuery({
    queryKey: ['targets'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/targets', { params: { query: { limit: 100 } } })),
  })

  const saveTarget = useMutation({
    mutationFn: async (body: SaveTarget) =>
      unwrap(await api.POST('/api/v1/targets', { body })),
    onSuccess: async (ref) => {
      setSaved(ref)
      setFormError(null)
      setId(ref.id)
      setExpectedRev(String(ref.rev))
      await queryClient.invalidateQueries({ queryKey: ['targets'] })
    },
  })

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFormError(null)
    setSaved(null)

    const trimmedId = id.trim()
    const revNumber = Number(expectedRev)
    if (!trimmedId) {
      setFormError('请填写目标 ID')
      return
    }
    if (!Number.isInteger(revNumber) || revNumber < 0) {
      setFormError('expected_rev 必须是非负整数')
      return
    }
    if (!name.trim()) {
      setFormError('请填写名称')
      return
    }
    if (!profile.trim()) {
      setFormError('请填写 profile')
      return
    }
    if (!build.trim()) {
      setFormError('请填写 build')
      return
    }

    saveTarget.mutate({
      id: trimmedId,
      expected_rev: revNumber,
      spec: {
        name: name.trim(),
        profile: profile.trim(),
        build: build.trim(),
      },
    })
  }

  function loadFromRevision(row: TargetRevision) {
    setId(row.id)
    setExpectedRev(String(row.rev))
    setName(row.spec.name)
    setProfile(row.spec.profile)
    setBuild(row.spec.build)
    setSaved(null)
    setFormError(null)
    saveTarget.reset()
  }

  const errorText = formError ?? (saveTarget.isError ? formatApiError(saveTarget.error) : null)

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">目标</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          管理测试目标的不可变修订（名称、环境 profile 与构建版本）。
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>追加目标修订</CardTitle>
          <CardDescription>
            提交后生成新修订；expected_rev 必须等于当前最大修订号（新目标为 0）。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="target-id">目标 ID</Label>
              <Input
                id="target-id"
                value={id}
                onChange={(event) => setId(event.target.value)}
                placeholder="例如：checkout"
                autoComplete="off"
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="target-expected-rev">expected_rev</Label>
              <Input
                id="target-expected-rev"
                type="number"
                min={0}
                step={1}
                value={expectedRev}
                onChange={(event) => setExpectedRev(event.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="target-name">名称</Label>
              <Input
                id="target-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：收银台"
                autoComplete="off"
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="target-profile">Profile</Label>
              <Input
                id="target-profile"
                value={profile}
                onChange={(event) => setProfile(event.target.value)}
                placeholder="例如：staging"
                autoComplete="off"
              />
            </div>
            <div className="grid gap-1.5 sm:col-span-2">
              <Label htmlFor="target-build">Build</Label>
              <Input
                id="target-build"
                value={build}
                onChange={(event) => setBuild(event.target.value)}
                placeholder="例如：2026.12.18-1"
                autoComplete="off"
              />
            </div>
            <div className="flex items-center gap-3 sm:col-span-2">
              <Button type="submit" disabled={saveTarget.isPending}>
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
          {errorText && <p className="mt-3 text-sm text-destructive">{errorText}</p>}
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
          {targets.isPending && <p className="text-sm text-muted-foreground">加载中…</p>}
          {targets.isError && (
            <p className="text-sm text-destructive">加载失败：{formatApiError(targets.error)}</p>
          )}
          {targets.data && targets.data.items.length === 0 && (
            <p className="text-sm text-muted-foreground">还没有目标修订，先创建一个。</p>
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
