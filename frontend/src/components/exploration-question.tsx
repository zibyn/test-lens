import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { AttentionCountdown } from '@/components/exploration-task-summary'
import { ErrorAlert } from '@/components/feedback'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import type { ExplorationAttention, ExplorationRequest } from '@/lib/exploration'

type ReplyIntent = 'answer' | 'end'
type BrowserSessionRef = components['schemas']['BrowserSessionRef']

export function ExplorationQuestionPanel({
  requestId,
  attention,
  mode = 'question',
}: {
  requestId: string
  attention: ExplorationAttention
  mode?: 'question' | 'manual'
}) {
  const manual = mode === 'manual'
  const queryClient = useQueryClient()
  const interactionId = attention.interaction_id
  const [text, setText] = useState('')
  const replyMutation = useMutation({
    mutationFn: async ({ intent, value }: { intent: ReplyIntent; value: string }) => {
      if (!interactionId) throw new Error('缺少交互编号')
      return unwrap(
        await api.POST(
          '/api/v1/exploration-requests/{request_id}/interactions/{interaction_id}/reply',
          {
            params: { path: { request_id: requestId, interaction_id: interactionId } },
            body: { intent, text: value.length > 0 ? value : null },
          },
        ),
      )
    },
    onSuccess: async (request: ExplorationRequest) => {
      queryClient.setQueryData(['exploration-request', request.id], request)
      if (manual) {
        // 人力交互一答复即结束，不等浏览器会话轮询撤销，避免残留页面控制。
        queryClient.setQueryData<BrowserSessionRef | undefined>(
          ['browser-session', 'explorationRequest', requestId],
          (current) => (current ? { ...current, manual: null } : current),
        )
      }
      await queryClient.invalidateQueries({ queryKey: ['exploration-requests'] })
    },
  })
  const options = attention.options ?? []
  const pending = replyMutation.isPending

  return (
    <Alert className="border-warning/30">
      <AlertTitle className="text-warning">{manual ? '探索已暂停' : '待补充信息'}</AlertTitle>
      <AlertDescription>
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <span className="text-sm font-medium text-foreground">{attention.question}</span>
            {attention.reason && (
              <span className="text-xs text-muted-foreground">缺少：{attention.reason}</span>
            )}
            <AttentionCountdown attention={attention} />
          </div>
          <FieldGroup className="gap-3">
            {options.length > 0 && (
              <Field>
                <FieldLabel>候选项</FieldLabel>
                <div className="flex flex-wrap gap-2">
                  {options.map((option) => (
                    <Button
                      key={option}
                      type="button"
                      size="sm"
                      variant={text === option ? 'default' : 'outline'}
                      disabled={pending}
                      onClick={() => setText(option)}
                    >
                      {option}
                    </Button>
                  ))}
                </div>
              </Field>
            )}
            <Field>
              <FieldLabel htmlFor="exploration-question-reply">
                {manual ? '补充方向（可选）' : '答复内容'}
              </FieldLabel>
              <Textarea
                id="exploration-question-reply"
                aria-label={manual ? '补充方向' : '答复内容'}
                value={text}
                maxLength={1000}
                disabled={pending}
                placeholder={
                  manual
                    ? '可选：补充下一步方向，保留原始目标与已发生事实'
                    : '填写完成目标所需的业务信息'
                }
                onChange={(event) => setText(event.target.value)}
              />
              <FieldDescription>
                {manual
                  ? '补充说明会发给模型并保留原始目标、访问入口和已发生事实；接管页面请在下方实时画面操作。'
                  : '答复会发送给模型，请只填写业务信息，不要填写密码、验证码、令牌等敏感内容。'}
              </FieldDescription>
            </Field>
          </FieldGroup>
          {replyMutation.isError && (
            <ErrorAlert
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() =>
                    replyMutation.mutate(
                      replyMutation.variables ?? { intent: 'answer', value: text },
                    )
                  }
                >
                  重试
                </Button>
              }
            >
              提交失败：{formatApiError(replyMutation.error)}
            </ErrorAlert>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {manual ? (
              <>
                <Button
                  type="button"
                  disabled={pending}
                  onClick={() => replyMutation.mutate({ intent: 'answer', value: '' })}
                >
                  {pending && replyMutation.variables?.intent === 'answer' && (
                    <Spinner data-icon="inline-start" />
                  )}
                  继续探索
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending || text.trim().length === 0}
                  onClick={() => replyMutation.mutate({ intent: 'answer', value: text.trim() })}
                >
                  提交补充说明
                </Button>
              </>
            ) : (
              <Button
                type="button"
                disabled={pending || text.trim().length === 0}
                onClick={() => replyMutation.mutate({ intent: 'answer', value: text.trim() })}
              >
                {pending && replyMutation.variables?.intent === 'answer' && <Spinner />}
                提交答复
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => replyMutation.mutate({ intent: 'end', value: text.trim() })}
            >
              {pending && replyMutation.variables?.intent === 'end' && <Spinner />}
              {manual ? '结束探索任务' : '无法提供，结束探索任务'}
            </Button>
          </div>
        </div>
      </AlertDescription>
    </Alert>
  )
}
