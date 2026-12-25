import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useRef, useState } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { CopyButton } from '@/components/copy-button'
import { DiscoveryDraftForm } from '@/components/discovery-draft-form'
import { ExplorationEvidence, ExplorationReportCard } from '@/components/exploration-evidence'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { StatusBadge } from '@/components/status-badge'
import { Badge } from '@/components/ui/badge'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import {
  latestReview,
  newIdempotencyKey,
  reviewDecisionMeta,
  reviewStatusMeta,
  type Exploration,
  type ExplorationReview,
  type ReviewDecision,
} from '@/lib/exploration'
import { formatMs, shortId } from '@/lib/format'

type SaveExplorationReview = components['schemas']['SaveExplorationReview']

export const Route = createFileRoute('/explorations/$explorationId')({
  component: ExplorationDetailRoute,
})

function ExplorationDetailRoute() {
  const { explorationId } = Route.useParams()
  return <ExplorationDetailPage key={explorationId} explorationId={explorationId} />
}

const REVIEW_OPTIONS: Array<{
  decision: ReviewDecision
  label: string
  variant: 'destructive' | 'outline' | 'default'
}> = [
  { decision: 'REJECTED', label: '驳回', variant: 'destructive' },
  { decision: 'NEEDS_EVIDENCE', label: '要求补证', variant: 'outline' },
  { decision: 'CONFIRMED', label: '确认并生成草稿', variant: 'default' },
]

function withPendingReview(exploration: Exploration, review: ExplorationReview): Exploration {
  const existing = exploration.reviews ?? []
  const reviews = existing.some((item) => item.id === review.id)
    ? existing
    : [...existing, review]
  return {
    ...exploration,
    reviews,
    report: {
      ...exploration.report,
      review_status: review.decision,
      latest_review_id: review.id,
    },
  }
}

function ExplorationDetailPage({ explorationId }: { explorationId: string }) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const draftFlushRef = useRef<(() => Promise<unknown>) | null>(null)
  const [reason, setReason] = useState('')
  const [reasonError, setReasonError] = useState<string | null>(null)
  const [reviewError, setReviewError] = useState<string | null>(null)
  const [pendingDecision, setPendingDecision] = useState<ReviewDecision | null>(null)
  const [draftVisible, setDraftVisible] = useState(true)
  const [unsavedDraft, setUnsavedDraft] = useState(false)
  const [pendingReview, setPendingReview] = useState<ExplorationReview | null>(null)
  const pendingReviewRef = useRef<{ payload: string; key: string } | null>(null)

  const explorationQuery = useQuery({
    queryKey: ['explorations', explorationId],
    queryFn: async ({ signal }) =>
      unwrap(
        await api.GET('/api/v1/explorations/{exploration_id}', {
          params: { path: { exploration_id: explorationId } },
          signal,
        }),
      ),
    retry: false,
    enabled: !unsavedDraft,
  })

  const exploration = explorationQuery.data
  const displayExploration =
    exploration &&
    pendingReview &&
    !(exploration.reviews ?? []).some((item) => item.id === pendingReview.id)
      ? withPendingReview(exploration, pendingReview)
      : exploration
  const reviews = displayExploration?.reviews ?? []
  const latest = latestReview(reviews)
  const confirmed = latest?.decision === 'CONFIRMED' ? latest : null
  const serverConfirmed =
    exploration &&
    confirmed &&
    latestReview(exploration.reviews)?.id === confirmed.id &&
    exploration.report.latest_review_id === confirmed.id
      ? confirmed
      : null
  const confirmationBlockReason =
    displayExploration?.report.confirmation_block_reason ?? null

  const saveReview = useMutation({
    mutationFn: async ({ body, key }: { body: SaveExplorationReview; key: string }) =>
      unwrap(
        await api.POST('/api/v1/explorations/{exploration_id}/reviews', {
          params: {
            path: { exploration_id: explorationId },
            header: { 'Idempotency-Key': key },
          },
          body,
        }),
      ),
    onMutate: async ({ body }) => {
      setPendingDecision(body.decision)
      setReviewError(null)
      await queryClient.cancelQueries({ queryKey: ['explorations', explorationId] })
    },
    onSuccess: async (review, { body }) => {
      pendingReviewRef.current = null
      setReason((current) => (current.trim() === body.reason ? '' : current))
      setPendingReview(review)
      setDraftVisible(body.decision === 'CONFIRMED')
      const parentRequestId =
        queryClient.getQueryData<Exploration>(['explorations', explorationId])
          ?.exploration_request_id ??
        exploration?.exploration_request_id ??
        null
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['explorations', explorationId] }),
        queryClient.invalidateQueries({ queryKey: ['explorations'] }),
        queryClient.invalidateQueries({ queryKey: ['exploration', explorationId] }),
        queryClient.invalidateQueries({ queryKey: ['exploration-requests'] }),
        ...(parentRequestId
          ? [queryClient.invalidateQueries({ queryKey: ['exploration-request', parentRequestId] })]
          : []),
      ])
    },
    onError: (error) => {
      setReviewError(formatApiError(error))
    },
    onSettled: () => {
      setPendingDecision(null)
    },
  })

  function submitReview(decision: ReviewDecision) {
    const trimmed = reason.trim()
    if (!trimmed) {
      setReasonError('请填写复核理由后再提交')
      document.getElementById('review-reason')?.focus()
      return
    }
    setReasonError(null)
    const body: SaveExplorationReview = { decision, reason: trimmed }
    const payload = JSON.stringify(body)
    if (!pendingReviewRef.current || pendingReviewRef.current.payload !== payload) {
      pendingReviewRef.current = { payload, key: newIdempotencyKey() }
    }
    saveReview.mutate({ body, key: pendingReviewRef.current.key })
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="探索复核"
        description={
          <span className="inline-flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs">{explorationId}</span>
            <CopyButton value={explorationId} label="复制探索 ID" />
            {exploration?.exploration_request_id && (
              <Link
                to="/explorations/tasks/$requestId"
                params={{ requestId: exploration.exploration_request_id }}
                className="font-mono text-xs underline-offset-4 hover:underline"
              >
                请求 {shortId(exploration.exploration_request_id)}
              </Link>
            )}
            {latest && (
              <StatusBadge meta={reviewDecisionMeta} code={latest.decision} />
            )}
          </span>
        }
        actions={
          <>
            <Button variant="outline" asChild>
              <Link
                to="/explorations"
                onClick={(event) => {
                  const flush = draftFlushRef.current
                  if (unsavedDraft || flush === null) return
                  event.preventDefault()
                  void (async () => {
                    try {
                      await flush()
                      await navigate({ to: '/explorations' })
                    } catch {
                      // The draft editor keeps the input and shows the save error.
                    }
                  })()
                }}
              >
                返回探索记录
              </Link>
            </Button>
            <Button variant="outline" asChild>
              <Link to="/runs">开始测试</Link>
            </Button>
          </>
        }
      />

      {explorationQuery.isPending && <LoadingState />}
      {explorationQuery.isError && (
        <ErrorAlert
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void explorationQuery.refetch()}
            >
              重试
            </Button>
          }
        >
          加载失败：{formatApiError(explorationQuery.error)}
        </ErrorAlert>
      )}

      {displayExploration && (
        <>
          <ExplorationReportCard exploration={displayExploration} />
          <ExplorationEvidence exploration={displayExploration} />

          <Card>
            <CardHeader>
              <CardTitle>人工复核</CardTitle>
              <CardDescription>
                原始探索记录不可改；复核只追加决定与理由。确认发现会生成可编辑草稿，但不等于批准发布要求。
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-5">
              <Field data-invalid={reasonError ? true : undefined}>
                <FieldLabel htmlFor="review-reason">复核理由（必填）</FieldLabel>
                <Textarea
                  id="review-reason"
                  value={reason}
                  placeholder="说明为什么驳回、需要补充哪些证据，或确认了哪些事实与待验证假设"
                  aria-invalid={reasonError ? true : undefined}
                  onChange={(event) => {
                    setReason(event.target.value)
                    setReasonError(null)
                    setReviewError(null)
                  }}
                />
                <FieldDescription>
                  复核决定追加在历史中，不会覆盖或删除已有探索内容。
                </FieldDescription>
                <FieldError>{reasonError}</FieldError>
              </Field>
              {unsavedDraft && (
                <ErrorAlert>请先在下方测试集草稿中重试保存或放弃修改，再提交新的复核决定。</ErrorAlert>
              )}
              {reviewError && <ErrorAlert>保存复核失败：{reviewError}</ErrorAlert>}
              {confirmationBlockReason && (
                <Alert className="border-warning/30">
                  <AlertTitle className="text-warning">暂不能确认发现</AlertTitle>
                  <AlertDescription>{confirmationBlockReason}</AlertDescription>
                </Alert>
              )}
              <div className="flex flex-wrap items-center gap-2">
                {REVIEW_OPTIONS.map((option) => {
                  const pending = pendingDecision === option.decision
                  const blocked = option.decision === 'CONFIRMED' && confirmationBlockReason !== null
                  return (
                    <Button
                      key={option.decision}
                      type="button"
                      variant={option.variant}
                      disabled={pendingDecision !== null || unsavedDraft || blocked}
                      onClick={() => submitReview(option.decision)}
                    >
                      {pending && <Spinner data-icon="inline-start" />}
                      {pending ? '处理中…' : option.label}
                    </Button>
                  )
                })}
              </div>

              {latest?.decision === 'NEEDS_EVIDENCE' &&
                displayExploration.exploration_request_id && (
                  <div
                    className="flex flex-col gap-2 rounded-lg border border-warning/30 p-3 text-sm"
                    data-supplement-redo
                  >
                    <div className="text-xs text-muted-foreground">最近补证理由</div>
                    <p className="whitespace-pre-wrap">{latest.reason}</p>
                    <div>
                      <Button variant="outline" asChild>
                        <Link
                          to="/explorations/new"
                          search={{ retry: displayExploration.exploration_request_id }}
                        >
                          查看理由并重做
                        </Link>
                      </Button>
                    </div>
                  </div>
                )}

              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-medium">复核历史</h3>
                  <Badge
                    variant={reviewStatusMeta(latest).variant}
                    data-review-status={latest?.decision ?? 'PENDING'}
                  >
                    当前：{reviewStatusMeta(latest).label}
                  </Badge>
                </div>
                {reviews.length === 0 ? (
                  <EmptyState title="尚未复核" description="填写理由并选择驳回、补证或确认。" compact />
                ) : (
                  <ul className="flex flex-col gap-2">
                    {[...reviews].reverse().map((review: ExplorationReview) => (
                      <li key={review.id} className="rounded-lg border p-3">
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <StatusBadge meta={reviewDecisionMeta} code={review.decision} />
                          <span className="font-mono">{shortId(review.id)}</span>
                          <span>{formatMs(review.created_ms)}</span>
                        </div>
                        <p className="mt-2 whitespace-pre-wrap text-sm">{review.reason}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </CardContent>
          </Card>

          {confirmed && draftVisible && serverConfirmed && exploration && (
            <DiscoveryDraftForm
              key={confirmed.id}
              exploration={exploration}
              review={confirmed}
              onCancel={() => setDraftVisible(false)}
              onUnsavedChange={setUnsavedDraft}
              flushRef={draftFlushRef}
            />
          )}
          {confirmed && draftVisible && !serverConfirmed && !explorationQuery.isError && (
            <Card id="task-draft" className="scroll-mt-4">
              <CardContent className="py-6">
                <LoadingState label="读取确认后的可回放动作与草稿…" />
              </CardContent>
            </Card>
          )}
          {confirmed && !draftVisible && (
            <Card>
              <CardHeader>
                <CardTitle className="flex flex-wrap items-center gap-2">
                  测试集草稿已折叠
                  <Badge variant="success">已确认</Badge>
                </CardTitle>
                <CardDescription>
                  收起草稿不会创建版本。在本标签页中可继续编辑，也可前往测试集页追加新版本。
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-wrap gap-2">
                <Button type="button" onClick={() => setDraftVisible(true)}>
                  继续编辑草稿
                </Button>
                <Button variant="outline" asChild>
                  <Link to="/suites">为已有测试集追加版本</Link>
                </Button>
              </CardContent>
            </Card>
          )}
        </>
      )}
    </div>
  )
}
