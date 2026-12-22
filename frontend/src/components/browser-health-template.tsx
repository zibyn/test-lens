import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  BROWSER_HEALTH_ROWS,
  BROWSER_HEALTH_STEPS,
  BROWSER_HEALTH_TEMPLATE_NAME,
  type ParsedBrowserHealthTemplate,
} from '@/lib/browser-health-template'

export function BrowserHealthTemplatePreview() {
  return (
    <Alert>
      <AlertTitle>发布预览：{BROWSER_HEALTH_TEMPLATE_NAME}</AlertTitle>
      <AlertDescription className="flex flex-col gap-4">
        <p>
          一项用例、三条固定样例，期望显示均为“正常”。发布后在运行页选择已配置的浏览器环境即可执行，无需模型、命令或 JSON。
        </p>
        <div className="@container">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>样例行</TableHead>
                <TableHead>显示项</TableHead>
                <TableHead>稳定测试标识</TableHead>
                <TableHead>期望显示</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {BROWSER_HEALTH_ROWS.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="font-mono text-xs">{row.id}</TableCell>
                  <TableCell>{row.label}</TableCell>
                  <TableCell className="font-mono text-xs">{row.testid}</TableCell>
                  <TableCell>
                    <Badge variant="outline">{row.expected}</Badge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        <ol className="flex list-decimal flex-col gap-1 pl-5 text-sm">
          {BROWSER_HEALTH_STEPS.map((step) => (
            <li key={step.uses}>
              {step.label} <span className="font-mono text-xs text-muted-foreground">{step.uses}</span>
            </li>
          ))}
        </ol>
        <p className="text-xs text-muted-foreground">
          仅对界面显示作结论：显示“正常”通过，明确显示异常失败，未读到或未执行记为未知并保留原因。
        </p>
      </AlertDescription>
    </Alert>
  )
}

export function BrowserHealthReadable({ template }: { template: ParsedBrowserHealthTemplate }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="success">中文模板</Badge>
        <span className="text-sm font-medium">{template.name}</span>
      </div>
      <p className="text-sm text-muted-foreground">{template.goal}</p>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>样例行</TableHead>
            <TableHead>显示项</TableHead>
            <TableHead>稳定测试标识</TableHead>
            <TableHead>期望显示</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {template.rows.map((row) => (
            <TableRow key={row.id}>
              <TableCell className="font-mono text-xs">{row.id}</TableCell>
              <TableCell>{row.label}</TableCell>
              <TableCell className="font-mono text-xs">{row.testid}</TableCell>
              <TableCell>{row.expected}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <p className="text-xs text-muted-foreground">
        服务器浏览器打开固定路径，点击“展开”按钮后按测试标识读取文字；模型未配置也可执行。
      </p>
    </div>
  )
}
