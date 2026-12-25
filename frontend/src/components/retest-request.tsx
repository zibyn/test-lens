import { Link } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { formatApiError } from '@/api/client'
import { isExternal } from '@/lib/regression'
import { useSuiteVersion } from '@/lib/use-suite-version'

type Run = components['schemas']['Run']
type CompareResult = components['schemas']['CompareResult']

type FailedRow = components['schemas']['SelectionPair']

export function RetestRequest({
  run,
  result,
}: {
  run: Run
  result: CompareResult
}) {
  const version = useSuiteVersion(run.suite.id, run.suite.version)
  const failedRows = useMemo(() => {
    const externalIds = new Set(
      version.data?.spec.cases.filter(isExternal).map((item) => item.id),
    )
    const map = new Map<string, FailedRow>()
    for (const entry of result.comparison.rule_evidence) {
      if (entry.side === 'candidate' && entry.status === 'FAIL') {
        map.set(`${entry.case_id}/${entry.row_id}`, {
          case_id: entry.case_id,
          row_id: entry.row_id,
        })
      }
    }
    if (map.size === 0) {
      for (const change of result.comparison.changes) {
        if (change.after_counts.failed > 0) {
          map.set(`${change.case_id}/${change.row_id}`, {
            case_id: change.case_id,
            row_id: change.row_id,
          })
        }
      }
    }
    return Array.from(map.values()).filter((row) => externalIds.has(row.case_id))
  }, [result, version.data])

  const [selectedRowKey, setSelectedRowKey] = useState('')
  const effectiveRowKey = failedRows.some(
    (row) => `${row.case_id}/${row.row_id}` === selectedRowKey,
  )
    ? selectedRowKey
    : failedRows.length > 0
      ? `${failedRows[0].case_id}/${failedRows[0].row_id}`
      : ''
  const selectedRow = failedRows.find(
    (row) => `${row.case_id}/${row.row_id}` === effectiveRowKey,
  )

  return (
    <Card>
      <CardHeader>
        <CardTitle>复测外部事实样例</CardTitle>
        <CardDescription>
          外部事实由外部工具采集观测记录。请前往「导入评测」提交复测观测，平台按原测试集版本判定并生成新报告；旧运行与封存报告保持不变。
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <Alert>
          <AlertTitle>局部复测通过后仍需全量复测</AlertTitle>
          <AlertDescription>
            复测只验证所选失败样例；即使局部通过，也不能代替覆盖全部样例的全量测试与发布检查。
          </AlertDescription>
        </Alert>

        {version.isPending ? (
          <LoadingState label="加载测试集版本…" />
        ) : version.isError ? (
          <ErrorAlert>{formatApiError(version.error)}</ErrorAlert>
        ) : failedRows.length === 0 ? (
          <EmptyState
            title="本次对比没有可复测的外部事实失败样例"
            description="步骤用例可在运行页选择“复测失败样例”。"
          />
        ) : (
          <div className="flex flex-col gap-4">
            <FieldGroup className="grid gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="retest-row">复测失败样例</FieldLabel>
                <NativeSelect
                  id="retest-row"
                  className="w-full"
                  value={effectiveRowKey}
                  onChange={(event) => setSelectedRowKey(event.target.value)}
                >
                  {failedRows.map((row) => {
                    const key = `${row.case_id}/${row.row_id}`
                    return (
                      <NativeSelectOption key={key} value={key}>
                        {key}
                      </NativeSelectOption>
                    )
                  })}
                </NativeSelect>
                <FieldDescription>
                  测试集版本、目标被测版本与重复次数可在导入评测页确认后提交。
                </FieldDescription>
              </Field>
            </FieldGroup>
            <div>
              <Button asChild>
                <Link
                  to="/runs/import"
                  search={{
                    systemId: run.system.id,
                    buildId: run.build.id,
                    suiteId: run.suite.id,
                    suiteVersion: run.suite.version,
                    repeats: run.repeats,
                    selectionKind: 'selected',
                    ...(selectedRow
                      ? { caseId: selectedRow.case_id, rowId: selectedRow.row_id }
                      : {}),
                  }}
                >
                  前往导入评测复测
                </Link>
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
