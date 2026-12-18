import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { useState, type FormEvent } from 'react'
import { api, unwrap } from '@/api/client'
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
import { formatDate } from '@/lib/format'
import { isActive, runStatusMeta } from '@/lib/run-status'

export const Route = createFileRoute('/runs/')({ component: RunsPage })

function RunsPage() {
  const queryClient = useQueryClient()
  const [name, setName] = useState('')

  const runs = useQuery({
    queryKey: ['runs'],
    queryFn: async () => unwrap(await api.GET('/api/runs')),
    refetchInterval: (query) =>
      query.state.data?.some((run) => isActive(run.status)) ? 1500 : false,
  })

  const createRun = useMutation({
    mutationFn: async (runName: string) =>
      unwrap(await api.POST('/api/runs', { body: { name: runName } })),
    onSuccess: async () => {
      setName('')
      await queryClient.invalidateQueries({ queryKey: ['runs'] })
    },
  })

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmed = name.trim()
    if (trimmed) {
      createRun.mutate(trimmed)
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">评测运行</h1>
        <p className="mt-1 text-sm text-muted-foreground">创建运行并查看执行状态与报告。</p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>新建评测运行</CardTitle>
          <CardDescription>提交后立即入队，由 worker 异步入库并生成报告。</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="flex flex-wrap items-end gap-3">
            <div className="grid w-full max-w-sm gap-1.5">
              <Label htmlFor="run-name">运行名称</Label>
              <Input
                id="run-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：基线回归"
                maxLength={200}
              />
            </div>
            <Button type="submit" disabled={createRun.isPending || !name.trim()}>
              {createRun.isPending ? '提交中…' : '开始运行'}
            </Button>
          </form>
          {createRun.isError && (
            <p className="mt-3 text-sm text-destructive">{createRun.error.message}</p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>运行列表</CardTitle>
          <CardDescription>进行中的运行会自动刷新状态。</CardDescription>
        </CardHeader>
        <CardContent>
          {runs.isPending && <p className="text-sm text-muted-foreground">加载中…</p>}
          {runs.isError && (
            <p className="text-sm text-destructive">加载失败：{runs.error.message}</p>
          )}
          {runs.data && runs.data.length === 0 && (
            <p className="text-sm text-muted-foreground">还没有评测运行，先创建一个。</p>
          )}
          {runs.data && runs.data.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>名称</TableHead>
                  <TableHead>状态</TableHead>
                  <TableHead>创建时间</TableHead>
                  <TableHead>完成时间</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {runs.data.map((run) => {
                  const meta = runStatusMeta[run.status]
                  return (
                    <TableRow key={run.id}>
                      <TableCell>
                        <Link
                          to="/runs/$runId"
                          params={{ runId: run.id }}
                          className="font-medium underline-offset-4 hover:underline"
                        >
                          {run.name}
                        </Link>
                      </TableCell>
                      <TableCell>
                        <Badge variant={meta.variant} className={meta.className}>
                          {meta.label}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {formatDate(run.created_at)}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {formatDate(run.finished_at)}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
