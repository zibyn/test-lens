import { Badge } from '@/components/ui/badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import type { ParsedBrowserHealthTemplate } from '@/lib/browser-health-template'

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
