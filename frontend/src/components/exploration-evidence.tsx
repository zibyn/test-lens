import { AlertTriangleIcon } from 'lucide-react'
import { EvidenceMedia } from '@/components/evidence-media'
import { EmptyState } from '@/components/feedback'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  attachmentStatusLabel,
  cleanupStatusMeta,
  conclusionStatusMeta,
  evidenceAction,
  evidenceNote,
  evidenceRefHasResultMaterial,
  evidenceTarget,
  executionStateMeta,
  findingIsActionOnly,
  reportReviewStatusMeta,
  stopDetailText,
  stopReasonMeta,
  type Evidence,
  type Exploration,
  type ExplorationArtifact,
  type ExplorationAttachmentStatus,
  type ExplorationTimelineEntry,
} from '@/lib/exploration'
import { formatMs } from '@/lib/format'

function formatValue(value: unknown): string {
  if (value === undefined) return '—'
  if (value === null) return 'null'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function AttachmentCell({
  step,
  artifacts,
}: {
  step: Evidence
  artifacts: ExplorationArtifact[]
}) {
  if (step.missing_reason) {
    return (
      <div className="flex flex-col gap-1">
        <Badge variant="warning">缺证</Badge>
        <span className="whitespace-normal text-xs text-muted-foreground">
          {step.missing_reason}
        </span>
      </div>
    )
  }
  if (step.attachment_ref) {
    const matched = artifacts.find((item) => item.id === step.attachment_ref)
    if (matched) {
      return <EvidenceMedia evidence={step} artifacts={artifacts} />
    }
    return (
      <div className="flex flex-col gap-1">
        <Badge variant="outline">附件引用 {step.attachment_ref}</Badge>
        <span className="whitespace-normal text-xs text-muted-foreground">
          仅为本地受限引用，平台不提供在线链接或本地路径
        </span>
      </div>
    )
  }
  return <span className="text-xs text-muted-foreground">未提供截图</span>
}

function FactsCell({ facts }: { facts: Record<string, unknown> }) {
  if (Object.keys(facts).length === 0) {
    return <span className="text-xs text-muted-foreground">—</span>
  }
  return (
    <details>
      <summary className="cursor-pointer text-xs text-muted-foreground">查看事实</summary>
      <pre className="mt-1 max-h-52 max-w-72 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-2 font-mono text-[11px]">
        {JSON.stringify(facts, null, 2)}
      </pre>
    </details>
  )
}


const TIMELINE_ACTION_LABELS: Record<string, string> = {
  read: '读取',
  open: '转页',
  navigate: '转页',
  click: '点击',
  fill: '填写',
  press: '按键',
  select: '选择',
  check: '勾选',
  hover: '悬停',
  wait: '等待',
  finish: '结束',
  rejected: '已拒绝',
  blocked: '已阻止',
  reroute: '换路提示',
  wait_login: '等待登录',
  ask_user: '待补充信息',
  clarified: '已收到补充信息',
  clarification_ended: '已结束补充信息',
  manual_pause: '人工暂停',
  manual_resume: '人工介入结束',
  suggestion_discarded: '丢弃暂停前建议',
}

export function ExplorationTimeline({
  entries,
}: {
  entries: ExplorationTimelineEntry[] | undefined
}) {
  if (!entries || entries.length === 0) return null
  const ordered = [...entries].sort((left, right) => left.seq - right.seq)
  return (
    <Card>
      <CardHeader>
        <CardTitle>近期时间线</CardTitle>
        <CardDescription>
          按时间顺序显示脱敏后的动作、结果与停止原因，不包含模型内部推理、原始表单值或登录信息。
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ol className="flex flex-col gap-2">
          {ordered.map((entry) => {
            const isStop = entry.kind === 'stop'
            const stopMeta = isStop ? stopReasonMeta(entry.action) : null
            const actionLabel = isStop
              ? (stopMeta?.label ?? entry.action)
              : (TIMELINE_ACTION_LABELS[entry.action] ?? entry.action)
            const detail = isStop
              ? stopDetailText(entry.target, entry.action) || entry.detail || entry.target
              : entry.detail
            return (
              <li
                key={`${entry.seq}:${entry.kind}:${entry.action}`}
                data-timeline-kind={entry.kind}
                data-timeline-action={entry.action}
                className="flex flex-wrap items-start gap-2 rounded-md border px-3 py-2 text-sm"
              >
                <span className="pt-0.5 font-mono text-xs text-muted-foreground">
                  #{entry.seq}
                </span>
                <Badge variant={isStop ? (stopMeta?.variant ?? 'secondary') : 'secondary'}>
                  {actionLabel}
                </Badge>
                {entry.target && (
                  <span className="whitespace-normal break-all pt-0.5 font-mono text-xs text-muted-foreground">
                    {entry.target}
                  </span>
                )}
                {detail && (
                  <span className="min-w-0 flex-1 whitespace-normal break-words text-muted-foreground">
                    {detail}
                  </span>
                )}
                {entry.evidence_step !== null && entry.evidence_step !== undefined && (
                  <Badge variant="outline">证据 {entry.evidence_step}</Badge>
                )}
              </li>
            )
          })}
        </ol>
      </CardContent>
    </Card>
  )
}

const ATTACHMENT_VARIANT: Record<
  ExplorationAttachmentStatus,
  'success' | 'warning' | 'destructive' | 'secondary'
> = {
  AVAILABLE: 'success',
  MISSING: 'warning',
  EXPIRED: 'warning',
  UNAVAILABLE: 'destructive',
  NONE: 'secondary',
}

function durationText(ms: number): string {
  if (ms < 1000) return `${ms} ms`
  const seconds = ms / 1000
  return `${seconds.toFixed(1)} 秒`
}

export function ExplorationReportCard({ exploration }: { exploration: Exploration }) {
  const report = exploration.report
  const findings = report.findings ?? []
  const unverified = report.unverified ?? []
  const evidenceGaps = report.evidence_gaps ?? []
  const manualInterventions = report.manual_interventions ?? []
  const replayGaps = report.replay_gaps ?? []
  const artifacts = exploration.artifacts ?? []
  const conclusionMeta = conclusionStatusMeta[report.conclusion.status]
  const reviewMeta = reportReviewStatusMeta[report.review_status]
  const cleanupMeta = cleanupStatusMeta[report.cleanup.status]
  const executionMeta = stopReasonMeta(report.execution.stop_reason)
  const executionState = report.execution.state
  const stopDetail = stopDetailText(
    report.execution.stop_detail,
    report.execution.stop_reason,
  )

  return (
    <div className="flex flex-col gap-6" data-report-status={report.conclusion.status}>
      <Card>
        <CardHeader>
          <CardTitle>探索记录</CardTitle>
          <CardDescription>
            直接回答探索目标；执行状态、智能体结论与复核状态分开显示。模型引用只表示可追溯，
            不等于人工复核通过。
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <dl className="grid gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <dt className="text-xs text-muted-foreground">目标</dt>
              <dd className="mt-1 text-sm">{exploration.goal}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">执行状态</dt>
              <dd className="mt-1 flex flex-wrap items-center gap-2 text-sm">
                <Badge variant={executionMeta.variant}>{executionMeta.label}</Badge>
                <span className="font-mono text-xs text-muted-foreground">
                  {executionState ? executionStateMeta[executionState].label : '历史记录'}
                </span>
                {stopDetail && (
                  <span className="basis-full text-xs text-muted-foreground">{stopDetail}</span>
                )}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">复核状态</dt>
              <dd
                className="mt-1 flex flex-wrap items-center gap-2 text-sm"
                data-review-status={report.review_status}
              >
                <Badge variant={reviewMeta.variant}>{reviewMeta.label}</Badge>
                {report.latest_review_id && (
                  <span className="font-mono text-xs text-muted-foreground">
                    {report.latest_review_id}
                  </span>
                )}
              </dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-xs text-muted-foreground">智能体结论</dt>
              <dd className="mt-1 flex flex-col gap-2 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={conclusionMeta.variant}>{conclusionMeta.label}</Badge>
                  {report.conclusion.goal_reached !== null && (
                    <span className="text-xs text-muted-foreground">
                      {report.conclusion.goal_reached ? '模型声明目标已达成' : '模型结论为未达成'}
                    </span>
                  )}
                </div>
                {report.conclusion.text && (
                  <p className="whitespace-pre-wrap">{report.conclusion.text}</p>
                )}
                {report.conclusion.basis && (
                  <p className="text-xs text-muted-foreground">
                    简短依据：{report.conclusion.basis}
                  </p>
                )}
                {report.conclusion.reason && (
                  <p className="text-xs text-warning">{report.conclusion.reason}</p>
                )}
              </dd>
            </div>
          </dl>
          <div className="flex flex-wrap items-center gap-2 border-t pt-4 text-sm">
            <span className="text-xs text-muted-foreground">测试数据清理</span>
            <Badge variant={cleanupMeta.variant}>{cleanupMeta.label}</Badge>
            {report.cleanup.detail && (
              <span className="text-xs text-muted-foreground">{report.cleanup.detail}</span>
            )}
            {report.cleanup.status === 'NOT_CONFIGURED' && (
              <span className="text-xs text-muted-foreground">
                访问入口未配置清理钩子，清理状态未确认。
              </span>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            发现与证据
            <Badge variant={findings.length > 0 ? 'secondary' : 'outline'}>
              {findings.length} 条
            </Badge>
          </CardTitle>
          <CardDescription>
            每条发现定位到本次探索任务的真实步骤与脱敏附件；越界、自引或没有步骤依据的模型自述已被过滤。
          </CardDescription>
        </CardHeader>
        <CardContent>
          {findings.length === 0 ? (
            <EmptyState title="没有带有效步骤引用的发现" compact />
          ) : (
            <ul className="flex flex-col gap-4">
              {findings.map((finding, index) => {
                const actionOnly = findingIsActionOnly(finding)
                const hasMaterial = finding.evidence.some(evidenceRefHasResultMaterial)
                const hasMixed = hasMaterial && finding.evidence.some(
                  (ref) => !evidenceRefHasResultMaterial(ref),
                )
                return (
                  <li
                    key={`${index}-${finding.text}`}
                    className="rounded-lg border p-3"
                    data-action-only={actionOnly ? 'true' : 'false'}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{finding.text}</span>
                      {finding.steps.map((stepNo) => (
                        <Badge key={stepNo} variant="outline">
                          步骤 {stepNo}
                        </Badge>
                      ))}
                      {actionOnly ? (
                        <Badge variant="warning">仅有操作记录</Badge>
                      ) : hasMixed ? (
                        <Badge variant="warning">部分仅有操作记录</Badge>
                      ) : (
                        <Badge variant="success">可核对结果</Badge>
                      )}
                    </div>
                    <div className="mt-3 flex flex-col gap-3">
                      {finding.evidence.map((ref) => {
                        const step = exploration.steps.find(
                          (item) => item.step === ref.step && item.source === ref.source,
                        )
                        const hasMaterialRef = evidenceRefHasResultMaterial(ref)
                        return (
                          <div
                            key={`${ref.source}:${ref.step}`}
                            id={`evidence-step-${ref.step}`}
                            className="flex flex-col gap-2 rounded-md bg-muted/40 p-2 text-xs"
                            data-result-material={hasMaterialRef ? 'true' : 'false'}
                            data-attachment-status={ref.attachment_status}
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge variant="secondary">步骤 {ref.step}</Badge>
                              <span className="break-all font-mono text-muted-foreground">
                                {ref.object}
                              </span>
                              <Badge variant={ATTACHMENT_VARIANT[ref.attachment_status]}>
                                {attachmentStatusLabel[ref.attachment_status]}
                              </Badge>
                              <Badge variant={hasMaterialRef ? 'success' : 'warning'}>
                                {hasMaterialRef ? '可核对结果' : '仅有操作记录'}
                              </Badge>
                              {ref.attachment_ref && (
                                <span className="font-mono text-muted-foreground">
                                  {ref.attachment_ref}
                                </span>
                              )}
                            </div>
                            {ref.read_value && (
                              <div
                                className="flex flex-wrap items-baseline gap-2 rounded bg-background/70 px-2 py-1"
                                data-read-value={ref.read_value}
                              >
                                <span className="text-muted-foreground">读取值</span>
                                <span className="whitespace-pre-wrap break-words font-mono text-foreground">
                                  {ref.read_value}
                                </span>
                              </div>
                            )}
                            {ref.missing_reason && (
                              <span className="text-muted-foreground">{ref.missing_reason}</span>
                            )}
                            {ref.attachment_status === 'AVAILABLE' ? (
                              step ? (
                                <EvidenceMedia evidence={step} artifacts={artifacts} />
                              ) : (
                                <span className="text-muted-foreground">原步骤记录不可用</span>
                              )
                            ) : (
                              <span className="text-muted-foreground">
                                {ref.attachment_status === 'EXPIRED'
                                  ? '附件已过期，不能作为可用截图核对。'
                                  : ref.attachment_status === 'UNAVAILABLE'
                                    ? '附件不可用，无法在线查看截图。'
                                    : ref.attachment_status === 'NONE'
                                      ? '该步骤从未提供截图附件。'
                                      : ref.missing_reason
                                        ? '截图缺失或未保存，不能作为可用截图核对。'
                                        : '截图缺失，不能作为可用截图核对。'}
                              </span>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2">
            无法判定与证据缺口
            <Badge
              variant={unverified.length > 0 ? 'warning' : 'secondary'}
              data-summary="unverified"
            >
              无法判定 {unverified.length} 项
            </Badge>
            <Badge
              variant={evidenceGaps.length > 0 ? 'warning' : 'secondary'}
              data-summary="evidence-gaps"
            >
              证据缺口 {evidenceGaps.length} 项
            </Badge>
            {unverified.length === 0 && evidenceGaps.length === 0 && (
              <Badge variant="success" data-summary="clean">
                无标记
              </Badge>
            )}
          </CardTitle>
          <CardDescription>
            无法判定数与去重后的证据缺口数分开统计，任一项大于零都会显示警示。缺少智能体结论、模型声明无有效证据、停止原因、人工操作缺口、仅有操作记录的发现与附件问题都在这里列出。
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {unverified.length === 0 ? (
            <EmptyState title="没有无法判定项" compact />
          ) : (
            <ul className="flex flex-col gap-2">
              {unverified.map((item) => (
                <li key={item} className="flex items-start gap-2 text-sm">
                  <AlertTriangleIcon
                    className="mt-0.5 size-4 shrink-0 text-warning"
                    aria-hidden="true"
                  />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-col gap-2">
            <h3 className="text-sm font-medium">证据缺口</h3>
            {evidenceGaps.length === 0 ? (
              <span className="text-xs text-muted-foreground">没有记录证据缺口</span>
            ) : (
              <ul className="flex flex-col gap-1.5 text-xs text-muted-foreground">
                {evidenceGaps.map((gap, index) => (
                  <li key={`${index}-${gap.step ?? 'note'}-${gap.reason}`}>
                    {gap.step !== null ? `步骤 ${gap.step}：` : ''}
                    {gap.reason}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </CardContent>
      </Card>

      {(manualInterventions.length > 0 || replayGaps.length > 0) && (
        <Card>
          <CardHeader>
            <CardTitle>人工介入</CardTitle>
            <CardDescription>
              人工接管时段、补充方向与脱敏结果。人工操作和暂停前未执行的建议不会编译成自动回放步骤。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {manualInterventions.length > 0 && (
              <ul className="flex flex-col gap-2">
                {manualInterventions.map((item) => (
                  <li key={`${item.step}:${item.started_ms}`} className="rounded-md border p-3 text-sm">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <Badge variant="secondary">步骤 {item.step}</Badge>
                      <span>耗时 {durationText(item.duration_ms)}</span>
                      <span>结果 {item.result}</span>
                      {item.control_used && <Badge variant="warning">使用页面控制</Badge>}
                    </div>
                    {item.direction && (
                      <p className="mt-2 whitespace-pre-wrap text-xs">补充方向：{item.direction}</p>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {replayGaps.length > 0 && (
              <Alert className="border-warning/30">
                <AlertTitle className="text-warning">转用例存在复现缺口</AlertTitle>
                <AlertDescription>
                  <ul className="flex list-disc flex-col gap-1 pl-4 text-xs">
                    {replayGaps.map((gap) => (
                      <li key={gap.step}>{gap.reason}</li>
                    ))}
                  </ul>
                  <p className="mt-2 text-xs">
                    转成回归测试用例时请在草稿中补充缺失步骤，或仅保留可独立回放的片段。
                  </p>
                </AlertDescription>
              </Alert>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  )
}

export function ExplorationEvidence({ exploration }: { exploration: Exploration }) {
  const artifacts = exploration.artifacts ?? []
  const observations = exploration.steps.filter(
    (step) => step.source !== 'agent' && step.source !== 'policy',
  )
  const speculations = exploration.steps.filter((step) => step.source === 'agent')
  const policySteps = exploration.steps.filter((step) => step.source === 'policy')
  const stopMeta = stopReasonMeta(exploration.stop_reason)
  const missingFromSteps = exploration.steps
    .filter((step) => step.missing_reason)
    .map((step) => `步骤 ${step.step}：${step.missing_reason}`)
  const missingRecords = new Set(exploration.missing_evidence)
  const missingItems = Array.from(new Set([...missingRecords, ...missingFromSteps]))

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle>这次探索做了什么</CardTitle>
          <CardDescription>
            网址、目标、停止原因与来源范围。原始记录保存后不可修改，复核只追加决定与理由。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <dt className="text-xs text-muted-foreground">网址</dt>
              <dd className="mt-1 break-all font-mono text-xs">{exploration.url}</dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-xs text-muted-foreground">目标</dt>
              <dd className="mt-1 text-sm">{exploration.goal}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">停止原因</dt>
              <dd className="mt-1 flex flex-wrap items-center gap-2">
                <Badge variant={stopMeta.variant}>{stopMeta.label}</Badge>
                <span className="font-mono text-xs text-muted-foreground">
                  {exploration.stop_reason}
                </span>
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">来源</dt>
              <dd className="mt-1 flex flex-wrap gap-1.5">
                {exploration.sources.length === 0 ? (
                  <span className="text-sm text-muted-foreground">—</span>
                ) : (
                  exploration.sources.map((source) => (
                    <Badge key={source} variant="secondary">
                      {source}
                    </Badge>
                  ))
                )}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">创建时间</dt>
              <dd className="mt-1 text-sm">{formatMs(exploration.created_ms)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">步骤数</dt>
              <dd className="mt-1 text-sm tabular-nums">{exploration.steps.length}</dd>
            </div>
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            缺证
            <Badge variant={missingItems.length > 0 ? 'warning' : 'success'}>
              {missingItems.length > 0 ? `${missingItems.length} 项` : '无标记'}
            </Badge>
          </CardTitle>
          <CardDescription>
            记录 {missingRecords.size} 项 · 步骤 {missingItems.length - missingRecords.size} 项
          </CardDescription>
        </CardHeader>
        <CardContent>
          {missingItems.length === 0 ? (
            <EmptyState title="没有标记缺证" compact />
          ) : (
            <ul className="flex flex-col gap-2">
              {missingItems.map((item) => (
                <li key={item} className="flex items-start gap-2 text-sm">
                  <AlertTriangleIcon
                    className="mt-0.5 size-4 shrink-0 text-warning"
                    aria-hidden="true"
                  />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>观察记录</CardTitle>
          <CardDescription>
            已执行的具体动作、所在页面与来源。脱敏截图经受控 API 读取，默认保留 30 天（以部署配置的保留期限为准）；历史本地引用不会拼成链接。
          </CardDescription>
        </CardHeader>
        <CardContent>
          {observations.length === 0 ? (
            <EmptyState title="没有已观察步骤" />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>步骤</TableHead>
                    <TableHead>来源</TableHead>
                    <TableHead>页面 / 对象</TableHead>
                    <TableHead>动作</TableHead>
                    <TableHead>目标</TableHead>
                    <TableHead>观测时间</TableHead>
                    <TableHead>事实</TableHead>
                    <TableHead>附件 / 缺证</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {observations.map((step) => (
                    <TableRow key={`${step.source}:${step.step}`}>
                      <TableCell className="tabular-nums">{step.step}</TableCell>
                      <TableCell>
                        <Badge variant="secondary">{step.source}</Badge>
                      </TableCell>
                      <TableCell className="whitespace-normal break-all font-mono text-xs">
                        {step.object}
                      </TableCell>
                      <TableCell className="whitespace-normal text-xs">
                        <div>{evidenceAction(step)}</div>
                        {step.facts?.ok !== false &&
                          step.facts?.action === 'read' &&
                          typeof step.facts?.text === 'string' &&
                          step.facts.text.trim() && (
                            <div className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">
                              读取值：{step.facts.text}
                            </div>
                          )}
                      </TableCell>
                      <TableCell className="whitespace-normal break-all font-mono text-xs">
                        {evidenceTarget(step)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                        {formatMs(step.observed_at_ms)}
                      </TableCell>
                      <TableCell>
                        <FactsCell facts={step.facts ?? {}} />
                      </TableCell>
                      <TableCell>
                        <AttachmentCell step={step} artifacts={artifacts} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>推测与模型说明</CardTitle>
          <CardDescription>
            模型给出的到达判断与依据，仅作为待验证推测，不计入已观察事实。
          </CardDescription>
        </CardHeader>
        <CardContent>
          {speculations.length === 0 ? (
            <EmptyState title="没有模型推测记录" compact />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>步骤</TableHead>
                  <TableHead>页面 / 对象</TableHead>
                  <TableHead>说明</TableHead>
                  <TableHead>事实</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {speculations.map((step) => (
                  <TableRow key={`${step.source}:${step.step}`}>
                    <TableCell className="tabular-nums">{step.step}</TableCell>
                    <TableCell className="whitespace-normal break-all font-mono text-xs">
                      {step.object}
                    </TableCell>
                    <TableCell className="whitespace-normal text-xs">
                      {evidenceNote(step) || '—'}
                    </TableCell>
                    <TableCell>
                      <FactsCell facts={step.facts ?? {}} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {policySteps.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>策略停止记录</CardTitle>
            <CardDescription>执行器策略在越权、预算或不可用时留下的停止记录。</CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>步骤</TableHead>
                  <TableHead>页面 / 对象</TableHead>
                  <TableHead>策略说明</TableHead>
                  <TableHead>事实</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {policySteps.map((step) => (
                  <TableRow key={`${step.source}:${step.step}`}>
                    <TableCell className="tabular-nums">{step.step}</TableCell>
                    <TableCell className="whitespace-normal break-all font-mono text-xs">
                      {step.object}
                    </TableCell>
                    <TableCell className="whitespace-normal text-xs">
                      {formatValue(step.facts?.stop_reason ?? evidenceNote(step))}
                      {typeof step.facts?.code === 'string' && step.facts.code
                        ? `（${step.facts.code}）`
                        : ''}
                    </TableCell>
                    <TableCell>
                      <FactsCell facts={step.facts ?? {}} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {(exploration.safe_actions ?? []).length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>已复核的浏览器动作</CardTitle>
            <CardDescription>
              仅保留稳定的动作、定位与参数，不含临时页面序号，可供后续回放复核使用。
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>步骤</TableHead>
                  <TableHead>动作</TableHead>
                  <TableHead>路径 / 定位 / 参数</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(exploration.safe_actions ?? []).map((action) => {
                  const locator = action.locator
                  const nth = locator?.nth !== null && locator?.nth !== undefined ? ` nth=${locator.nth}` : ''
                  const target = locator?.testid
                    ? `testid=${locator.testid}`
                    : locator?.label
                      ? `label=${locator.label}`
                      : locator?.placeholder
                        ? `placeholder=${locator.placeholder}`
                        : locator
                          ? `role=${locator.role ?? ''} name=${locator.name ?? ''}`
                          : ''
                  const detail =
                    action.path ??
                    (action.key
                      ? `key=${action.key}`
                      : action.action === 'fill'
                        ? `${target}${nth} value=${action.value ?? ''}`
                        : action.action === 'select'
                          ? `${target}${nth} ${
                              action.label !== null && action.label !== undefined
                                ? `option_label=${action.label}`
                                : `value=${action.value ?? ''}`
                            }`
                          : action.action === 'check'
                            ? `${target}${nth} checked=${action.checked === true ? 'true' : 'false'}`
                            : `${target}${nth}`)
                  return (
                    <TableRow key={`${action.step}:${action.action}`}>
                      <TableCell className="tabular-nums">{action.step}</TableCell>
                      <TableCell>
                        <Badge variant="secondary">{action.action}</Badge>
                      </TableCell>
                      <TableCell className="whitespace-normal break-all font-mono text-xs">
                        {detail}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}
    </div>
  )
}
