import { Inject, Injectable } from '@nestjs/common'
import type { ConversationRunQueueEntity, ConversationEntity } from '@repo/db'
import { RunStatus, type AgentChatDto, type ChatAttachmentModel } from '@repo/shared'
import { AgentChatService } from '../chat.service.js'
import type { AgentDefinition } from '../../../domain/agents/types.js'
import { TurnWatchdog } from '../turn-watchdog.js'
import { TurnChunkPump, type UiChunkLike } from '../turn-chunk-pump.js'
import { STREAM_END_MARKER } from '../../stream/stream-response.js'
import { StreamRecorder } from '../../stream/stream-recorder.js'
import { prepareRuntime, prepareTurn } from '../turn-preparer.js'
import { finishFailedTurn, finishSucceededTurn, finishSuspendedTurn } from '../turn-finalizer.js'
import { classifyModelError } from '../turn-errors.js'
import { ModelNoResponseError } from '../../../foundation/errors.js'
import { AGENT_MAX_STEPS, AGENT_TOOL_CONCURRENCY } from '../../../foundation/constants.js'
import { memoryHistoryOptions } from '../../../adapters/mastra/agent-memory.js'
import { notifyRunStarted } from '../../run/run-notify.js'
import { cascadeStop } from '../../run/cascade-stop.js'
import { writeFallbackTitle } from '../../conversation/first-turn-title.js'
import { createLiveUsage } from '../../run/live-usage.js'
import { readStreamSteps, readStreamUsage } from '../../stream/stream-result.js'
import { toUsageRecord, mergeUsage } from '../../run/usage.js'
import { rollUpUsage } from '../../run/usage-roller.js'
import type { StepLike } from '../step-persister.js'
import {
  asRecord,
  asText,
  toQueuedUser,
  toSubAgentWake,
  wakeNoticeText,
  wakeCard,
} from '../../queue/queued-payload.js'

/**
 * 无头队列入口（排队用户消息 / 子 agent 完成唤醒）。
 *
 * 从 `AgentChatService` 搬出来的原因与首轮相同：会话 / 运行 / 控制面与"一轮怎么跑"分开；
 * 共享能力仍在 host 上。
 */
@Injectable()
export class QueueTurnService {
  constructor(@Inject(AgentChatService) private readonly host: AgentChatService) {}

  async startQueuedTurn(
    item: ConversationRunQueueEntity,
    claim?: (runId: string) => Promise<boolean>,
  ): Promise<{
    runId: string
    done: Promise<'succeeded' | 'failed' | 'canceled'>
  } | null> {
    const conversation = await this.host.conversationRepo.findEntity(item.conversationId)
    if (!conversation) throw new Error('会话不存在或已删除，队列项不再执行')
    const payload = asRecord(item.payload)
    if (!payload) throw new Error('队列项 payload 不是对象，无法调度')
    // 与 `chatStream` 同一口径：排队消息带 agentKey 时以它为准，否则用会话上的 agent
    const definition = this.host.registry.resolve(
      item.source === 'user'
        ? (asText(payload.agentKey) ?? conversation.agentKey)
        : conversation.agentKey,
    )
    const queue = { id: item.id, source: item.source, dedupeKey: item.dedupeKey }

    /**
     * 队列项抢到才允许起跑：`claim` 是 `dispatching -> started` 的条件 UPDATE。
     * 抢不到（已被删会话 / 取消 / 换手）时，这一行 pending run 必须立刻取消 ——
     * 否则会留下一条永远"在进行中"的审计记录，并占住会话的活动 run 唯一索引。
     */
    const claimRun = async (run: {
      id: string
      engineRunId: string
      taskId: string | null
    }): Promise<boolean> => {
      if (!claim) return true
      try {
        if (await claim(run.id)) return true
      } catch (error) {
        await this.host.runs.finish(run.id, { status: RunStatus.Canceled }).catch(() => undefined)
        throw error
      }
      await this.host.runs.finish(run.id, { status: RunStatus.Canceled })
      return false
    }

    if (item.source === 'subagent') {
      const wake = toSubAgentWake(payload)
      if (!wake) throw new Error('子 agent 唤醒 payload 缺少 subAgentId / subRunId / name')
      const run = await this.host.startRun(
        conversation,
        definition.key,
        conversation.userId,
        'subagent',
        { deferStart: true },
      )
      if (!(await claimRun(run))) return null
      await this.host.runs.markRunning(run.id, run.engineRunId)
      const done = this.executeQueuedTurn({
        run,
        conversation,
        definition,
        userId: conversation.userId,
        isAdmin: payload.isAdmin === true,
        origin: 'subagent',
        message: wakeNoticeText(wake),
        internalNotice: wakeNoticeText(wake),
        card: wakeCard(wake),
        queue,
      })
      return { runId: run.id, done }
    }

    const user = toQueuedUser(payload)
    if (!user) throw new Error('用户排队消息 payload 缺少 message')
    const run = await this.host.startRun(
      conversation,
      definition.key,
      conversation.userId,
      'user',
      {
        deferStart: true,
        ...(user.requestId ? { requestId: user.requestId } : {}),
      },
    )
    if (!(await claimRun(run))) return null
    await this.host.runs.markRunning(run.id, run.engineRunId)
    const done = this.executeQueuedTurn({
      run,
      conversation,
      definition,
      userId: conversation.userId,
      isAdmin: user.isAdmin,
      origin: 'user',
      message: user.message,
      ...(user.modelId ? { modelId: user.modelId } : {}),
      ...(user.attachments ? { attachments: user.attachments } : {}),
      card: null,
      queue,
    })
    return { runId: run.id, done }
  }

  /**
   * 无头执行一轮（没有 HTTP 响应）：所有内容只进**时间线 + Redis 输出记录 + 广播**。
   *
   * 与 {@link chatStream} 共用同一套模型解析 / 上下文组装 / 录制器 / 收尾与用量口径，
   * 区别只在"写给谁"：这里没有 `response`，前端靠 `conversation.run.started` 自动续流，
   * 断线重连走 `GET /agent/run/stream` 从输出记录补发。
   */
  private async executeQueuedTurn(input: {
    run: { id: string; engineRunId: string; taskId: string | null }
    conversation: ConversationEntity
    definition: AgentDefinition
    userId: string
    isAdmin: boolean
    origin: 'user' | 'subagent'
    message: string
    internalNotice?: string
    attachments?: readonly ChatAttachmentModel[]
    modelId?: string
    card: Record<string, unknown> | null
    queue: { id: string; source: string; dedupeKey: string | null }
  }): Promise<'succeeded' | 'failed' | 'canceled'> {
    const { run, conversation, definition, userId, origin } = input
    const startedAt = Date.now()
    const abort = new AbortController()
    this.host.activeRuns.set(run.id, abort)

    let unsubscribeStop: (() => void) | null = null
    /** 看护：心跳续租（无头路径额外写 Redis 进度心跳）+ 首 token 超时 */
    const watchdog = new TurnWatchdog({
      runs: this.host.runs,
      runId: run.id,
      firstTokenTimeoutMs: this.host.config.firstTokenTimeoutMs,
      startedAt,
      onHeartbeat: () => {
        void this.host.streams
          .patchRun(run.id, { heartbeatAt: new Date().toISOString() })
          .catch(() => undefined)
      },
      onTimeout: () => abort.abort(),
      onFirstToken: (elapsedMs) => this.host.engineTelemetry?.firstToken(elapsedMs),
    })

    /** 一个片段 → AG-UI 事件 → 输出记录 + 广播（断线重连按 rev 补发） */
    const messageIdRef: { value: string } = { value: '' }
    const emit = async (chunk: unknown): Promise<number> =>
      this.host.agui.emit({
        runId: run.id,
        threadId: conversation.id,
        chunk,
        messageIdRef,
      })

    try {
      // 排队过一段时间的用户消息也要登记 / 物化附件（与 `chatStream` 同一入口；失败不阻塞）
      if (origin === 'user' && input.attachments && input.attachments.length > 0) {
        await this.host.registerInboundFiles(conversation, run.id, userId, input.isAdmin, [
          ...input.attachments,
        ])
      }
      const dto = {
        message: input.message,
        ...(input.modelId ? { modelId: input.modelId } : {}),
        ...(input.attachments ? { attachments: [...input.attachments] } : {}),
      } as AgentChatDto
      const prepared = await prepareTurn(this.host.prepareDeps, {
        conversation,
        definition,
        run,
        userId: conversation.userId,
        isAdmin: input.isAdmin,
        input: dto,
        origin,
        abortSignal: abort.signal,
        writeUserMessage: origin === 'user',
        ...(input.internalNotice ? { internalNotice: input.internalNotice } : {}),
        snapshotExtra: {
          origin,
          queue: input.queue,
          ...(input.card ? { subAgent: input.card } : {}),
        },
        ...(input.card ? { card: input.card } : {}),
      })
      const { model, modelInstance, built, titlePromise } = prepared

      const streamId = `${run.id}-${Date.now()}-queue`
      await this.host.runs.setActiveStream(run.id, streamId)
      await this.host.streams.startRun(run.id, {
        status: RunStatus.Running,
        stage: 'generating',
        streamId,
        rev: 0,
        step: 0,
      })

      const recorder = new StreamRecorder(
        this.host.timelines,
        { conversationId: conversation.id, runId: run.id },
        {
          metas: this.host.toolMetas,
          isKnownTool: this.host.isKnownToolKey,
        },
      )
      const pump = new TurnChunkPump({
        runId: run.id,
        conversationId: conversation.id,
        recorder,
        agui: this.host.agui,
        streams: this.host.streams,
        runs: this.host.runs,
        logger: this.host.logger,
        messageIdRef,
        onFirstToken: () => watchdog.markFirstTokenSeen(),
      })
      watchdog.startHeartbeat()

      try {
        unsubscribeStop = await this.host.streams.subscribeStop(run.id, () => abort.abort())
      } catch (error) {
        this.host.logger.warn('ai.stream.stop_subscribe_failed', {
          runId: run.id,
          reason: error instanceof Error ? error.message : String(error),
        })
      }

      // 先把"这一轮的身份"写进输出记录：续流连接的第一块就能拿到 runId（含来源）
      await emit({
        type: 'data-run',
        data: {
          runId: run.id,
          conversationId: conversation.id,
          agentKey: definition.key,
          origin,
        },
      })
      if (input.card) {
        await emit({
          type: 'data-subagent-completed',
          id: String(input.card.subRunId ?? run.id),
          data: input.card,
        })
      }
      // 输出记录与进度已就绪 → 再通知"新的一轮开始了"：前端收到后立刻接流不会 204
      await notifyRunStarted(this.host.runNotifyDeps, conversation.id, run.id, origin)

      const { requestContext, memoryThread } = await prepareRuntime(this.host.prepareDeps, {
        conversation,
        definition,
        run,
        userId: conversation.userId,
        isAdmin: input.isAdmin,
        model,
        origin,
        abortSignal: abort.signal,
      })
      const agent = this.host.requireMastra().getAgent(definition.key)

      watchdog.armFirstToken()
      const output = await agent.stream(built.messages as never, {
        maxSteps: AGENT_MAX_STEPS,
        toolCallConcurrency: AGENT_TOOL_CONCURRENCY,
        abortSignal: abort.signal,
        requestContext,
        memory: {
          ...memoryThread,
          options: memoryHistoryOptions(built.snapshot.windowTokens),
        },
        savePerStep: true,
        model: modelInstance.mastraInstance as never,
        runId: run.engineRunId,
        closeOnSuspend: true,
        prepareStep: this.host.buildPrepareStep(built.snapshot.windowTokens),
      })
      const uiStream = createLiveUsage({ runId: run.id, startedAt }).wrap(output)
      const reader = (uiStream as unknown as ReadableStream<UiChunkLike>).getReader()
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        await pump.consume(next.value)
        if (pump.suspended) break
      }

      if (abort.signal.aborted) {
        await recorder.flushPending()
        throw new Error(watchdog.timedOut ? 'first_token_timeout' : 'stream_aborted_by_user')
      }
      await recorder.flushPending()

      if (pump.suspended) {
        const suspendSteps = (await readStreamSteps(output)) as unknown as StepLike[]
        const persistedSuspend = await recorder.finish(suspendSteps)
        await finishSuspendedTurn(
          {
            runs: this.host.runs,
            logger: this.host.logger,
            agui: this.host.agui,
            approvalPort: this.host.approvalPort ?? null,
            telemetry: this.host.engineTelemetry ?? null,
          },
          {
            runId: run.id,
            conversationId: conversation.id,
            usage: await rollUpUsage(
              this.host.runs,
              run.id,
              toUsageRecord(await readStreamUsage(output)),
            ),
            stepCount: suspendSteps.length,
            toolCallCount: persistedSuspend.toolCallCount,
            durationMs: Date.now() - startedAt,
            finishStream: false,
            logEvent: 'ai.stream.suspended',
            logFields: { origin },
          },
        )
        watchdog.stop()
        return 'succeeded'
      }

      const steps = (await readStreamSteps(output)) as unknown as StepLike[]
      const persisted = await recorder.finish(steps)
      // 记忆抽取只属于用户消息（子 agent 唤醒不是用户说的）；命名已与主回答并行跑完
      const extracted =
        origin === 'user'
          ? await this.host.extractMemory({
              conversationId: conversation.id,
              runId: run.id,
              userId,
              agentKey: definition.key,
              userMessage: input.message,
              turnCount: conversation.turnCount,
              model,
            })
          : null
      const title = await titlePromise
      const usageBase = await rollUpUsage(
        this.host.runs,
        run.id,
        toUsageRecord(await readStreamUsage(output)),
      )
      let usage = usageBase
      for (const extra of [title?.usage, extracted?.usage]) {
        if (extra) usage = { ...usage, ...mergeUsage(usage, extra) }
      }
      const durationMs = Date.now() - startedAt
      await finishSucceededTurn(
        {
          runs: this.host.runs,
          conversations: this.host.conversationRepo,
          logger: this.host.logger,
          emitUsage: emit,
        },
        {
          runId: run.id,
          conversationId: conversation.id,
          usage,
          stepCount: steps.length,
          toolCallCount: persisted.toolCallCount,
          durationMs,
          firstTokenMs:
            recorder.firstOutputAtMs === null ? null : recorder.firstOutputAtMs - startedAt,
          logEvent: 'ai.stream.queued_turn_succeeded',
          logFields: { origin },
        },
      )
      return 'succeeded'
    } catch (error) {
      const durationMs = Date.now() - startedAt
      const reason = error instanceof Error ? error.message : String(error)
      const timedOut = watchdog.timedOut
      const canceled = !timedOut && abort.signal.aborted
      const mapped = timedOut
        ? new ModelNoResponseError(this.host.config.firstTokenTimeoutMs)
        : canceled
          ? null
          : classifyModelError(error)
      return await finishFailedTurn(
        {
          runs: this.host.runs,
          timelines: this.host.timelines,
          logger: this.host.logger,
          cascadeStop: (runId, conversationId) =>
            cascadeStop(this.host.cascadeStopDeps, runId, conversationId),
          writeFallbackTitle: () =>
            writeFallbackTitle(this.host.titleDeps, conversation, input.message),
        },
        {
          kind: timedOut ? 'timeout' : canceled ? 'canceled' : 'failed',
          runId: run.id,
          conversationId: conversation.id,
          durationMs,
          reason,
          origin,
          ...(timedOut ? { timeoutMs: this.host.config.firstTokenTimeoutMs } : {}),
          ...(canceled ? { operator: userId } : {}),
          ...(mapped ? { mapped } : {}),
          logEvent: timedOut
            ? 'ai.stream.queued_turn_first_token_timeout'
            : canceled
              ? 'ai.stream.queued_turn_canceled'
              : 'ai.stream.queued_turn_failed',
          logFields: { origin },
          writeTitle: origin === 'user',
          clearActiveStream: false,
        },
      )
    } finally {
      watchdog.stop()
      watchdog.markFirstTokenSeen()
      try {
        if (unsubscribeStop) unsubscribeStop()
      } catch {
        // 取消订阅失败无碍：那条订阅连接会随进程 / Redis 自然回收
      }
      this.host.activeRuns.delete(run.id)
      try {
        await emit({ type: STREAM_END_MARKER })
      } catch {
        // 广播失败无碍：补发连接会被客户端的 idle 处理或下一次刷新收敛
      }
      // 冲掉残余增量再清进度键（清完 broadcast 就没有收件人了）
      try {
        await this.host.agui.dispose(run.id)
      } catch {
        // 合并器收尾失败只影响最后 ≤100ms 的增量，时间线里已有已闭合内容
      }
      try {
        await this.host.streams.clearRun(run.id)
      } catch {
        // Redis 短暂不可用不改变终态：看门狗以 Postgres 的心跳为准
      }
    }
  }

  /** 会话忙：把用户消息排进 `conversation_run_queue`（`source=user`，priority 0） */
}
