import { UploadIcon } from 'lucide-react'
import { useMemo, useState, type ChangeEvent } from 'react'
import { ErrorAlert } from '@/components/feedback'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import {
  NativeSelect,
  NativeSelectOptGroup,
  NativeSelectOption,
} from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'
import {
  columnLabel,
  type EditorCase,
  type SuiteEditorState,
} from '@/lib/suite-editor'
import {
  SAMPLE_ID_TARGET,
  SAMPLE_IGNORE_TARGET,
  applySampleImport,
  parseSampleTable,
  previewSampleImport,
  sampleColumnRole,
  suggestSampleMapping,
  type SampleColumnTarget,
  type SampleImportIssue,
} from '@/lib/suite-samples'

function formatIssue(issue: SampleImportIssue): string {
  const parts: string[] = []
  if (issue.row !== undefined) parts.push(`第 ${issue.row} 行`)
  if (issue.column !== undefined) parts.push(`第 ${issue.column} 列`)
  const location = parts.join('')
  if (location && !issue.message.includes(location)) {
    return `${location}：${issue.message}`
  }
  return issue.message
}

export function SampleImportPanel({
  state,
  caseIndex,
  caseItem,
  idPrefix,
  onChange,
  onCancel,
}: {
  state: SuiteEditorState
  caseIndex: number
  caseItem: EditorCase
  idPrefix: string
  onChange: (next: SuiteEditorState) => void
  onCancel: () => void
}) {
  const [text, setText] = useState('')
  const [mapping, setMapping] = useState<SampleColumnTarget[] | undefined>(undefined)
  const [fileName, setFileName] = useState<string | null>(null)
  const [confirmIssues, setConfirmIssues] = useState<SampleImportIssue[]>([])

  const parsed = useMemo(() => parseSampleTable(text), [text])
  const preview = useMemo(
    () => previewSampleImport(state, caseIndex, parsed, mapping),
    [state, caseIndex, parsed, mapping],
  )
  const inputColumns = caseItem.columns.filter(
    (column) => sampleColumnRole(caseItem, column.key) === 'input',
  )
  const expectationColumns = caseItem.columns.filter(
    (column) => sampleColumnRole(caseItem, column.key) === 'expectation',
  )
  const mappedColumns = preview.columns.filter(
    (column) => column.role === 'input' || column.role === 'expectation',
  )
  const issues = confirmIssues.length > 0 ? confirmIssues : preview.issues
  const textId = `${idPrefix}-sample-import-text`
  const fileId = `${idPrefix}-sample-import-file`

  function changeText(next: string) {
    setText(next)
    setMapping(undefined)
    setConfirmIssues([])
  }

  async function readFile(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget
    const file = input.files?.[0]
    if (!file) return
    const content = await file.text()
    setFileName(file.name)
    changeText(content)
    input.value = ''
  }

  function changeTarget(columnIndex: number, value: string) {
    setMapping(
      preview.targets.map((target, index) =>
        index === columnIndex ? value : target,
      ),
    )
    setConfirmIssues([])
  }

  function confirm() {
    const effectiveTargets =
      mapping ?? suggestSampleMapping(caseItem, parsed.headers)
    const result = applySampleImport(state, caseIndex, parsed, effectiveTargets)
    if (!result.applied) {
      setConfirmIssues(result.preview.issues)
      return
    }
    setConfirmIssues([])
    onChange(result.state)
    onCancel()
  }

  return (
    <section
      className="flex flex-col gap-3 rounded-md border bg-muted/20 p-3"
      aria-label={`导入用例 ${caseIndex + 1} 样例`}
    >
      <div>
        <h4 className="text-sm font-medium">导入样例到用例 {caseIndex + 1}</h4>
        <p className="text-xs text-muted-foreground">
          粘贴带表头的表格（制表符或逗号分隔）或选择 UTF-8 CSV 文件。内容只在浏览器内解析，确认前不会改动草稿，也不会把原始文件上传到模型或新存储。
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={textId}>粘贴表格文本</FieldLabel>
          <Textarea
            id={textId}
            aria-label={`用例 ${caseIndex + 1} 导入表格文本`}
            value={text}
            onChange={(event) => changeText(event.target.value)}
            placeholder={
              '粘贴带表头的多行文本，例如：\n被测对象 ID\t被测版本 ID\t期望版本号'
            }
            className="min-h-24 font-mono text-xs"
            autoComplete="off"
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={fileId}>选择 CSV 文件</FieldLabel>
          <Input
            id={fileId}
            type="file"
            accept=".csv,text/csv,text/plain"
            aria-label={`用例 ${caseIndex + 1} 选择 CSV 文件`}
            onChange={(event) => void readFile(event)}
          />
          <FieldDescription>
            {fileName
              ? `已读取 ${fileName}，内容已填入粘贴文本，可继续核对列映射。`
              : '选择文件后会在本地按 UTF-8 读取并填入粘贴文本。'}
          </FieldDescription>
        </Field>
      </div>

      {text.trim() !== '' && (
        <>
          <div className="flex flex-col gap-2">
            <div>
              <h5 className="text-sm font-medium">列映射</h5>
              <p className="text-xs text-muted-foreground">
                请为每列选择映射目标。独立预期列只承接清单中独立给出的期望值；实际输出列不会自动映射为预期。
              </p>
            </div>
            <div className="overflow-x-auto rounded-md border">
              <table className="w-full text-sm">
                <thead className="bg-muted/40">
                  <tr className="text-left text-xs font-medium">
                    <th className="px-2 py-2">表格列</th>
                    <th className="px-2 py-2">表头</th>
                    <th className="px-2 py-2">映射到</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.columns.map((column, columnIndex) => (
                    <tr key={`${column.column}-${column.header}`} className="border-t">
                      <td className="px-2 py-2 text-xs">第 {column.column} 列</td>
                      <td className="px-2 py-2 font-mono text-xs">
                        {column.header || '（空表头）'}
                      </td>
                      <td className="px-2 py-2">
                        <NativeSelect
                          size="sm"
                          aria-label={`用例 ${caseIndex + 1} 列映射 第 ${column.column} 列`}
                          value={preview.targets[columnIndex] ?? ''}
                          onChange={(event) =>
                            changeTarget(columnIndex, event.target.value)
                          }
                          className="min-w-56"
                        >
                          <NativeSelectOption value="">
                            未处理（需映射或忽略）
                          </NativeSelectOption>
                          <NativeSelectOption value={SAMPLE_ID_TARGET}>
                            样例编号（保留显式编号）
                          </NativeSelectOption>
                          <NativeSelectOption value={SAMPLE_IGNORE_TARGET}>
                            忽略（列入未使用字段）
                          </NativeSelectOption>
                          {inputColumns.length > 0 && (
                            <NativeSelectOptGroup label="输入字段">
                              {inputColumns.map((column) => (
                                <NativeSelectOption key={column.key} value={column.key}>
                                  输入：{columnLabel(column.key)}（{column.key}）
                                </NativeSelectOption>
                              ))}
                            </NativeSelectOptGroup>
                          )}
                          {expectationColumns.length > 0 && (
                            <NativeSelectOptGroup label="独立预期字段">
                              {expectationColumns.map((column) => (
                                <NativeSelectOption key={column.key} value={column.key}>
                                  独立预期：{columnLabel(column.key)}（{column.key}）
                                </NativeSelectOption>
                              ))}
                            </NativeSelectOptGroup>
                          )}
                        </NativeSelect>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {issues.length > 0 && (
            <ErrorAlert>
              <div>
                <p>有 {issues.length} 项问题，修正前不会追加任何样例：</p>
                <ul className="mt-1 list-disc pl-5 text-xs">
                  {issues.map((issue, index) => (
                    <li key={`${issue.row ?? ''}-${issue.column ?? ''}-${index}`}>
                      {formatIssue(issue)}
                    </li>
                  ))}
                </ul>
              </div>
            </ErrorAlert>
          )}

          {preview.samples.length > 0 && (
            <div className="flex flex-col gap-2">
              <h5 className="text-sm font-medium">
                {preview.canCommit
                  ? `将追加 ${preview.samples.length} 条样例（追加后共 ${preview.resultingCount} 条）`
                  : `候选样例 ${preview.samples.length} 条（修正问题后才能追加，追加后共 ${preview.resultingCount} 条）`}
              </h5>
              <div className="overflow-x-auto rounded-md border">
                <table className="w-full text-sm">
                  <thead className="bg-muted/40">
                    <tr className="text-left text-xs font-medium">
                      <th className="px-2 py-2">原表行</th>
                      <th className="px-2 py-2">样例编号</th>
                      {mappedColumns.map((column) => (
                        <th key={`${column.column}-${column.target}`} className="px-2 py-2">
                          {column.targetLabel}
                          {column.role === 'expectation' ? '（独立预期）' : '（输入）'}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {preview.samples.map((sample) => (
                      <tr key={`${sample.row}-${sample.id}`} className="border-t align-top">
                        <td className="px-2 py-2 text-xs">第 {sample.row} 行</td>
                        <td className="px-2 py-2 font-mono text-xs">
                          {sample.id || '（未分配）'}
                        </td>
                        {mappedColumns.map((column) => (
                          <td
                            key={`${column.column}-${column.target}`}
                            className="whitespace-pre-wrap px-2 py-2 text-xs"
                          >
                            {sample.values[column.target] ?? ''}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {preview.unused.length > 0 && (
            <div className="flex flex-col gap-1">
              <h5 className="text-sm font-medium">未使用字段</h5>
              <ul className="list-disc pl-5 text-xs text-muted-foreground">
                {preview.unused.map((unused) => (
                  <li key={`${unused.column}-${unused.header}`}>
                    第 {unused.column} 列「{unused.header || '（空表头）'}」：
                    {unused.values.map((value) => value || '（空）').join('、')}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          disabled={!preview.canCommit}
          aria-label={`确认追加用例 ${caseIndex + 1} 样例`}
          onClick={confirm}
        >
          <UploadIcon />
          确认追加样例
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={`取消导入用例 ${caseIndex + 1} 样例`}
          onClick={onCancel}
        >
          取消
        </Button>
      </div>
    </section>
  )
}
