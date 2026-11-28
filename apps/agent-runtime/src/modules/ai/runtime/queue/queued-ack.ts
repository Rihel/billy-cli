import type { ConversationRunQueueEntity } from '@repo/db'
import type { AppLogger } from '@repo/kits'
import type { StreamPublisher } from '../../engine/ports.js'
import { UI_STREAM_HEADERS, endSse, type StreamResponseLike } from '../stream/stream-response.js'

/** 排队应答的依赖 */
export interface QueuedAckDeps {
  streams: StreamPublisher
  logger: AppLogger
  agui: {
    writeToResponse: (
      response: StreamResponseLike,
      chunk: unknown,
      ctx: { threadId: string; runId: string; messageId?: string },
    ) => void
  }
}

export interface QueuedAckInput {
  response: StreamResponseLike
  conversationId: string
  item: ConversationRunQueueEntity
  userId: string
  clientId?: string
}

/**
 * 排队应答：一帧 `data-queue` + 正常收尾（前端据此提示"已排队"，
 * 并等 `conversation.run.started` 自动续流）。
 *
 * main 不转发 HTTP 响应体、只转发 pub/sub 帧：这条应答必须再走一次 `publishControl`，
 * 否则前端收不到 `data-queue`、原始 POST 连接会一直挂着等收尾。
 */
export const writeQueuedAck = (deps: QueuedAckDeps, input: QueuedAckInput): void => {
  const chunk = {
    type: 'data-queue',
    data: {
      conversationId: input.conversationId,
      queueId: input.item.id,
      queued: true,
      message: '上一轮还在跑，这条消息已排队；轮到时页面会自动继续',
    },
  }
  const response = input.response
  response.writeHead(200, UI_STREAM_HEADERS)
  response.flushHeaders?.()
  response.on?.('error', () => undefined)
  deps.agui.writeToResponse(response, chunk, {
    threadId: input.conversationId,
    runId: input.item.id,
  })
  deps.agui.writeToResponse(
    response,
    { type: '__run_end__' },
    { threadId: input.conversationId, runId: input.item.id },
  )
  endSse(response)
  if (input.clientId) {
    void deps.streams
      .publishControl(
        { clientId: input.clientId, runId: input.item.id, conversationId: input.conversationId },
        chunk,
      )
      .catch((error: unknown) => {
        deps.logger.warn('ai.run_queue.ack_publish_failed', {
          conversationId: input.conversationId,
          queueId: input.item.id,
          reason: error instanceof Error ? error.message : String(error),
        })
      })
  }
  deps.logger.log('ai.chat.queued', {
    conversationId: input.conversationId,
    queueId: input.item.id,
    source: 'user',
  })
}
