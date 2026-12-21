import { DownloadIcon } from 'lucide-react'
import { useState } from 'react'
import { CopyButton } from '@/components/copy-button'
import { ErrorAlert } from '@/components/feedback'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { downloadJson } from '@/lib/download'
import { regressionRequest, type RegressionTask } from '@/lib/regression'

export function useRegressionExport(label: string) {
  const [result, setResult] = useState<{ file: string } | { error: string } | null>(null)

  function exportRequest(form: HTMLFormElement, task: RegressionTask, file: string) {
    const { request, error } = regressionRequest(new FormData(form), task)
    if (!request) {
      setResult({ error })
      return
    }
    downloadJson(file, request)
    setResult({ file })
  }

  const fields = (
    <>
      <FieldGroup className="grid gap-4 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="regression-target">授权目标网址</FieldLabel>
          <Input
            id="regression-target"
            name="target"
            type="url"
            placeholder="http://127.0.0.1:4310/orders"
            required
          />
          <FieldDescription>浏览器访问和审计查询均限定在该网址的来源内。</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="regression-script">项目脚本</FieldLabel>
          <Input
            id="regression-script"
            name="script"
            placeholder="examples/refund-regression.js"
            required
          />
          <FieldDescription>填写项目内受信任的 .js 或 .mjs 脚本相对路径。</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="regression-reset">测试数据重置路径</FieldLabel>
          <Input id="regression-reset" name="reset" defaultValue="/__admin/reset" required />
        </Field>
        <Field>
          <FieldLabel htmlFor="regression-cleanup">测试数据清理路径</FieldLabel>
          <Input id="regression-cleanup" name="cleanup" defaultValue="/__admin/cleanup" required />
        </Field>
        <Field className="sm:col-span-2">
          <FieldLabel htmlFor="regression-grants">授权动作（可选，逗号分隔）</FieldLabel>
          <Input
            id="regression-grants"
            name="grants"
            placeholder="fill_refund, submit_refund, approve_refund"
          />
          <FieldDescription>仅授权脚本需要的动作。留空时不授予额外动作。</FieldDescription>
        </Field>
      </FieldGroup>
      <div>
        <Button type="submit">
          <DownloadIcon />
          {label}
        </Button>
      </div>
      {result && ('error' in result ? (
        <ErrorAlert>{result.error}</ErrorAlert>
      ) : (
        <div className="flex flex-col gap-2 rounded-lg border p-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Badge variant="success">已导出</Badge>
            <span className="break-all font-mono text-xs">{result.file}</span>
            <CopyButton value={result.file} label="复制文件名" />
          </div>
          <p className="text-xs text-muted-foreground">
            将请求文件放在项目根目录，执行以下命令。执行器导入结果后，刷新下方运行列表查看。
          </p>
          <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">
            {`node runner/bin/regression.js --request ${result.file} --api-url ${window.location.origin}`}
          </pre>
        </div>
      ))}
    </>
  )
  return { fields, exportRequest, clear: () => setResult(null) }
}
