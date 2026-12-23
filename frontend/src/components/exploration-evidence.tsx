import { AlertTriangleIcon } from 'lucide-react'
import { EvidenceMedia } from '@/components/evidence-media'
import { EmptyState } from '@/components/feedback'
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
  evidenceAction,
  evidenceNote,
  evidenceTarget,
  stopDetailText,
  stopReasonMeta,
  type Evidence,
  type Exploration,
  type ExplorationArtifact,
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
  return <span className="text-xs text-muted-foreground">无附件</span>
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
                        {evidenceAction(step)}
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
