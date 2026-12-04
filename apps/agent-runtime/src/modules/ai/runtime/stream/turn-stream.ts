import type { AppLogger } from '@repo/kits'
import type { StreamPublisher } from '../../engine/ports.js'
import type { RunRepository } from '../run/run.repository.js'
import type { TimelineRepository } from '../run/timeline.repository.js'
import { TurnChunkPump } from '../agent/turn-chunk-pump.js'
import type { TurnWatchdog } from '../agent/turn-watchdog.js'
import { StreamRecorder } from './stream-recorder.js'
import type { ToolCallMetaStore } from '../../tools/engine/tool.meta.js'
import { UI_STREAM_HEADERS, type StreamResponseLike } from './stream-response.js'
import { createLiveUsage } from '../run/live-usage.js'
import type { AgUiEmitter } from './agui-emitter.js'

/** 建流与消费所需的依赖 */
export interface TurnStreamDeps {
  runs: RunRepository
  streams: StreamPublisher
  timelines: TimelineRepository
  logger: AppLogger
  agui: AgUiEmitter
  /** 录制器需要的工具审计旁证 */
  toolMetas: ToolCallMetaStore
  isKnownTool?: (key: string) => boolean
}

export interface OpenTurnStreamInput {
  run: { id: string; engineRunId: string }
  /** 这一轮用的模型（写进实时用量块，气泡里显示「提供方 / 模型」） */
  modelRef?: string
  conversationId: string
  /** 同一 run 多次建流时的后缀（续跑 / 队列各一个，便于区分） */
  streamIdSuffix?: string
  clientId?: string
  response?: StreamResponseLike
  watchdog: TurnWatchdog
  abortSignal: AbortSignal
  /** 跨副本停止信号到达时调它（通常是 `abort.abort()`） */
  onStop: () => void
  messageIdRef: { value: string }
}

/**
 * 建流：登记活动流 / 进度键、录制器、chunk 泵、心跳与跨副本停止订阅。
 *
 * 抽出来的原因：首轮 / 队列 / 续跑三条路径的建流顺序完全一样，任何一处漏掉
 * `setActiveStream` 或 `subscribeStop` 都会表现为"停止不生效"或"重连拿不到"。
 */
export const openTurnStream = async (
  deps: TurnStreamDeps,
  input: OpenTurnStreamInput,
): Promise<{
  recorder: StreamRecorder
  pump: TurnChunkPump
  unsubscribeStop: () => void
}> => {
  const streamId = `${input.run.id}-${Date.now()}${input.streamIdSuffix ?? ''}`
  await deps.runs.setActiveStream(input.run.id, streamId)
  if (input.clientId) await deps.streams.bindClient(input.run.id, input.clientId)
  await deps.streams.startRun(input.run.id, {
    status: 'running',
    stage: 'generating',
    streamId,
    rev: 0,
    step: 0,
  })
  const recorder = new StreamRecorder(
    deps.timelines,
    { conversationId: input.conversationId, runId: input.run.id },
    {
      metas: deps.toolMetas,
      ...(deps.isKnownTool ? { isKnownTool: deps.isKnownTool } : {}),
    },
  )
  const pump = new TurnChunkPump({
    runId: input.run.id,
    conversationId: input.conversationId,
    recorder,
    agui: deps.agui,
    streams: deps.streams,
    runs: deps.runs,
    logger: deps.logger,
    ...(input.response ? { response: input.response } : {}),
    messageIdRef: input.messageIdRef,
    onFirstToken: () => input.watchdog.markFirstTokenSeen(),
  })
  input.watchdog.startHeartbeat()
  let unsubscribeStop: () => void = () => undefined
  try {
    unsubscribeStop = await deps.streams.subscribeStop(input.run.id, input.onStop)
  } catch (error) {
    deps.logger.warn('ai.stream.stop_subscribe_failed', {
      runId: input.run.id,
      reason: error instanceof Error ? error.message : String(error),
    })
  }
  return { recorder, pump, unsubscribeStop }
}

export interface PipeTurnStreamInput {
  /** Mastra agent（只用到 stream；类型收在调用处，避免把 Mastra 泛型铺进来） */
  agent: unknown
  messages: unknown
  streamOptions: Record<string, unknown>
  run: { id: string; engineRunId: string }
  /** 这一轮用的模型（写进实时用量块，气泡里显示「提供方 / 模型」） */
  modelRef?: string
  conversationId: string
  startedAt: number
  recorder: StreamRecorder
  pump: TurnChunkPump
  response?: StreamResponseLike
  /** 响应体建流后先发的身份帧（`data-run`）；无头路径不传 */
  runHead?: { runId: string; conversationId: string; agentKey: string; origin?: string }
  messageIdRef: { value: string }
  abortSignal: AbortSignal
  watchdog: TurnWatchdog
  /** 响应头写出后回调（入口据此把 `streamStarted` 置 true） */
  onStarted?: () => void
}

/**
 * 消费模型流：`agent.stream` → 实时用量 → chunk 泵（录制 + 发射 + 进度）→ flush。
 *
 * 流式处理单独成文件的理由：它只关心"把模型输出变成事件"，与持久化收尾、
 * 队列调度、HTTP 入口都无关；入口负责准备与收尾。
 */
export const pipeTurnStream = async (
  deps: TurnStreamDeps,
  input: PipeTurnStreamInput,
): Promise<{ output: unknown; started: boolean }> => {
  const agent = input.agent as {
    stream: (messages: unknown, options: Record<string, unknown>) => Promise<unknown>
  }
  const output = await agent.stream(input.messages, input.streamOptions)
  const uiStream = createLiveUsage({
    runId: input.run.id,
    startedAt: input.startedAt,
    ...(input.modelRef ? { modelRef: input.modelRef } : {}),
  }).wrap(output)

  if (input.response) {
    const recorded = (uiStream as unknown as ReadableStream<Record<string, unknown>>).pipeThrough(
      new TransformStream<Record<string, unknown>, Record<string, unknown>>({
        transform: async (chunk, controller) => {
          // 先给客户端，再落库：用户的体感不该被落库拖慢
          await input.pump.consume(chunk, (outgoing) => controller.enqueue(outgoing))
        },
      }),
    )
    input.response.writeHead(200, UI_STREAM_HEADERS)
    input.response.flushHeaders?.()
    input.response.on?.('error', () => undefined)
    input.onStarted?.()
    if (input.runHead) {
      input.pump.rev = await deps.agui.emit({
        runId: input.run.id,
        threadId: input.conversationId,
        chunk: { type: 'data-run', data: input.runHead },
        response: input.response,
        messageIdRef: input.messageIdRef,
      })
    }
    const reader = recorded.getReader()
    for (;;) {
      const { done } = await reader.read()
      if (done) break
      // 挂起后 Mastra 的流不会自己结束（它在等 resume）：主动收流，按 suspended 收尾
      if (input.pump.suspended) break
    }
  } else {
    const reader = (uiStream as unknown as ReadableStream<Record<string, unknown>>).getReader()
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      await input.pump.consume(next.value)
      if (input.pump.suspended) break
    }
  }

  // 被中止时 Mastra 会**正常返回**（流被截断但不抛错）→ 必须自己判定"这不是成功，是取消"
  if (input.abortSignal.aborted) {
    await input.recorder.flushPending()
    throw new Error(input.watchdog.timedOut ? 'first_token_timeout' : 'stream_aborted_by_user')
  }
  // 收尾前把没有 text-end 的残余内容也落库（防御性：正常结束一般不会有）
  await input.recorder.flushPending()
  return { output, started: Boolean(input.response) }
}
