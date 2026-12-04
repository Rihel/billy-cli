import { Inject, Injectable } from '@nestjs/common'
import type { AgentChatDto } from '@repo/shared'
import { AgentChatService } from '../chat.service.js'
import {
  STREAM_END_MARKER,
  writeSse,
  type StreamResponseLike,
} from '../../stream/stream-response.js'
import { TurnWatchdog } from '../turn-watchdog.js'
import { openTurnStream, pipeTurnStream } from '../../stream/turn-stream.js'
import { streamFailureOf } from '../../stream/stream-recorder.js'
import { prepareRuntime, prepareTurn } from '../turn-preparer.js'
import { finishFailedTurn, finishSucceededTurn, finishSuspendedTurn } from '../turn-finalizer.js'
import { writeQueuedAck } from '../../queue/queued-ack.js'
import { ConversationBusyError, ModelNoResponseError } from '../../../foundation/errors.js'
import { AGENT_MAX_STEPS, AGENT_TOOL_CONCURRENCY } from '../../../foundation/constants.js'
import { memoryHistoryOptions } from '../../../adapters/mastra/agent-memory.js'
import { notifyRunStarted } from '../../run/run-notify.js'
import { cascadeStop } from '../../run/cascade-stop.js'
import { writeFallbackTitle } from '../../conversation/first-turn-title.js'
import { endSse } from '../../stream/stream-response.js'
import { classifyModelError } from '../turn-errors.js'
import { mergeUsage } from '../../run/usage.js'
import { readStreamSteps, readStreamUsage } from '../../stream/stream-result.js'
import { toUsageRecord } from '../../run/usage.js'
import { rollUpUsage } from '../../run/usage-roller.js'
import type { StepLike } from '../step-persister.js'

/**
 * 首轮流式入口。
 *
 * 从 `AgentChatService` 搬出来的原因：会话/运行/控制面与"一轮怎么跑"是两种职责；
 * 共享的会话解析、run 创建、上下文与 thread 仍在 host 上，入口只负责这一轮的时序。
 */
@Injectable()
export class StreamTurnService {
  constructor(@Inject(AgentChatService) private readonly host: AgentChatService) {}

  async chatStream(
    userId: string,
    input: AgentChatDto,
    response: StreamResponseLike,
    isAdmin = false,
    clientId?: string,
    /**
     * run 建好后的回调（引擎层靠它拿到 runId 并返回 `RunExecution`）。
     *
     * 必须在 `startRun` 之后、任何耗时准备（模型解析 / 上下文组装）之前调用：
     * Host 拿到 runId 才能建立事件订阅，否则建流前的失败会没有可挂的 runId。
     */
    onRunCreated?: (run: { id: string; conversationId: string; taskId: string | null }) => void,
  ): Promise<void> {
    const mastra = this.host.requireMastra()
    const conversation = await this.host.resolveConversation(userId, input)
    const definition = this.host.registry.resolve(input.agentKey ?? conversation.agentKey)

    /**
     * 会话忙（同一会话只允许一轮）时**入队**，不再用 3306 把用户挡回去。
     *
     * 这条 HTTP 连接只回一帧 `data-queue` 就结束（不挂在这里等上一轮跑完：
     * 连接一断消息就丢了）。真正起跑由 dispatcher 按优先级调度；新 run 启动时
     * `conversation.run.started` 会通知前端自动续流（`/agent/run/stream`）。
     */
    let run: { id: string; engineRunId: string; taskId: string | null }
    try {
      run = await this.host.startRun(conversation, definition.key, userId, 'user', {
        requestId: this.host.requestIdOf(input),
      })
    } catch (error) {
      if (error instanceof ConversationBusyError && this.host.runQueue) {
        const queued = await this.host.enqueueUserMessage(conversation, input, isAdmin)
        writeQueuedAck(this.host.queuedAckDeps, {
          response,
          conversationId: conversation.id,
          item: queued,
          userId,
          ...(clientId ? { clientId } : {}),
        })
        return
      }
      throw error
    }
    onRunCreated?.({ id: run.id, conversationId: conversation.id, taskId: run.taskId })
    await this.host.registerInboundFiles(conversation, run.id, userId, isAdmin, input.attachments)
    await notifyRunStarted(this.host.runNotifyDeps, conversation.id, run.id, 'user')
    const startedAt = Date.now()

    // 本进程内中止控制器：**在建流之前就登记**，否则"解析模型时用户点停止"找不到目标
    const abort = new AbortController()
    this.host.activeRuns.set(run.id, abort)
    if (clientId) await this.host.streams.bindClient(run.id, clientId)

    let unsubscribeStop: (() => void) | null = null
    /** 响应头是否已经发出（决定失败时是「抛回 HTTP」还是「按 SSE 收尾」） */
    let streamStarted = false
    /**
     * 建流返回的输出对象：**在 try 外声明**，catch 里要读它来算"这一轮已经烧了多少 token"
     * （取消 / 失败也要记账，否则刷新后这一轮的消耗凭空消失）。
     */
    let turnOutput: unknown = null
    /** 流里出现过的错误（录制器已落过错误卡，catch 不再重复落一行） */
    let streamError: string | null = null
    /** 看护：心跳续租（写 SSE 注释帧）+ 首 token 超时 */
    const watchdog = new TurnWatchdog({
      runs: this.host.runs,
      runId: run.id,
      firstTokenTimeoutMs: this.host.config.firstTokenTimeoutMs,
      startedAt,
      onHeartbeat: () => {
        if (streamStarted) writeSse(response, ': ping\n\n')
      },
      onTimeout: () => abort.abort(),
      onFirstToken: (elapsedMs) => this.host.engineTelemetry?.firstToken(elapsedMs),
    })

    try {
      const prepared = await prepareTurn(this.host.prepareDeps, {
        conversation,
        definition,
        run,
        userId,
        isAdmin,
        input,
        origin: 'user',
        abortSignal: abort.signal,
        writeUserMessage: true,
      })
      const { model, modelInstance, built, titlePromise } = prepared
      const agent = mastra.getAgent(definition.key)

      // ④ 建流：进度 / 录制器 / 心跳 / 跨副本停止
      const messageIdRef: { value: string } = { value: '' }
      const opened = await openTurnStream(this.host.streamDeps, {
        run,
        conversationId: conversation.id,
        clientId,
        response,
        watchdog,
        abortSignal: abort.signal,
        onStop: () => abort.abort(),
        messageIdRef,
      })
      const { recorder, pump } = opened
      unsubscribeStop = opened.unsubscribeStop

      const { requestContext, memoryThread } = await prepareRuntime(this.host.prepareDeps, {
        conversation,
        definition,
        run,
        userId,
        isAdmin,
        model,
        origin: 'user',
        abortSignal: abort.signal,
        userMessage: input.message,
      })

      // 模型可能"卡住不吐字"：从发起调用开始计时，第一段输出到了就撤（见上方 firstTokenTimer）
      watchdog.armFirstToken()
      const piped = await pipeTurnStream(this.host.streamDeps, {
        agent,
        messages: built.messages,
        startedAt,
        modelRef: model.modelRef,
        streamOptions: {
          maxSteps: AGENT_MAX_STEPS,
          // 工具调用并发策略：`called` = 只有真的调用了挂起类工具的那一步才串行。
          // 默认的 `available` 会因为工具集里有 ask-user-questions 把**整步**压成串行，
          // 子 agent 于是只能一个一个跑（见 constants.ts 的注释与闸门）
          toolCallConcurrency: AGENT_TOOL_CONCURRENCY,
          abortSignal: abort.signal,
          requestContext,
          // 历史按**这一轮的窗口**给 token 预算（条数不是容量的代理，Mastra 文档同口径）
          memory: {
            ...memoryThread,
            options: memoryHistoryOptions(built.snapshot.windowTokens),
          },
          savePerStep: true,
          // 显式传模型实例：不依赖 Agent 上的动态 model（Mastra 自解析配置那一层曾丢过多模态）
          model: modelInstance.mastraInstance as never,
          runId: run.engineRunId,
          closeOnSuspend: true,
          // 轮内预算：每一步前把工具结果的累计体积压回窗口预算内（与轮前压缩是两层）
          prepareStep: this.host.buildPrepareStep(built.snapshot.windowTokens),
        },
        run,
        conversationId: conversation.id,
        recorder,
        pump,
        response,
        runHead: { runId: run.id, conversationId: conversation.id, agentKey: definition.key },
        messageIdRef,
        abortSignal: abort.signal,
        watchdog,
        onStarted: () => {
          streamStarted = true
        },
      })
      const output = piped.output
      turnOutput = output

      /**
       * 工具挂起（`ask-user-questions`）：这一轮**没有结束**，只是停在等用户回答。
       *
       * 不能走下面的 `finish(Succeeded)`；否则会话被释放、快照被当成"已完成"，
       * 用户回答时没有可续跑的 run。这里把状态落成 `suspended`，保住 `engine_run_id` 与 Mastra 快照，
       * 回答时走 `/agent/chat/resume` 从同一条 run 继续。
       */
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
            response,
            messageIdRef,
            finishStream: true,
            logEvent: 'ai.stream.suspended',
          },
        )
        watchdog.stop()
        return
      }

      // 收尾：**先 Postgres 终态，再清 Redis 进度**（反过来会留下"没进度也没结果"的窗口）
      // 步骤 / 用量一律走 stream-result 的读取口径：`agent.stream()` 在**可恢复执行（durable）**下
      // 返回的是包装对象（`{ output, fullStream, … }`），真正的 `MastraModelOutput` 在 `output` 里 ——
      // 直接读 `output.steps` 会拿到 undefined（踩过的崩点，见 stream-result.ts 的注释）
      const steps = (await readStreamSteps(output)) as unknown as StepLike[]
      const persisted = await recorder.finish(steps)
      // 上游失败时 AI SDK 只发 error chunk、不抛异常：不在这里翻成失败，整个 run 会被记成 succeeded
      streamError = streamFailureOf(persisted, steps)
      if (streamError) throw new Error(streamError)
      // 记忆抽取仍在收尾（要读完整一轮）；命名已与主回答并行跑完，这里只等它并账
      const extracted = await this.host.extractMemory({
        conversationId: conversation.id,
        runId: run.id,
        userId,
        agentKey: definition.key,
        userMessage: input.message,
        turnCount: conversation.turnCount,
        model,
      })
      const title = await titlePromise
      const usageBase = await rollUpUsage(
        this.host.runs,
        run.id,
        toUsageRecord(await readStreamUsage(output)),
      )
      // 并账要**保留 usageBase 里的非 token 字段**（如 `subAgents`）：
      // `mergeUsage` 只逐字段加 token，直接把它的结果当 usage 会把那些字段抹掉（踩过：子 agent 明细消失）
      // 并账：命名 + 记忆抽取的用量都要进这一轮的账（mergeUsage 只加 token，非 token 字段要保留）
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
          emitUsage: (chunk) =>
            this.host.agui.emit({
              runId: run.id,
              threadId: conversation.id,
              chunk,
              response,
              messageIdRef,
            }),
        },
        {
          runId: run.id,
          conversationId: conversation.id,
          usage,
          stepCount: steps.length,
          toolCallCount: persisted.toolCallCount,
          durationMs,
          // 气泡里的「提供方 / 模型」：随用量一起下发，并写进 usage 的非 token 字段
          model: { ref: model.modelRef, name: model.displayName },
          firstTokenMs:
            recorder.firstOutputAtMs === null ? null : recorder.firstOutputAtMs - startedAt,
          logEvent: 'ai.stream.succeeded',
        },
      )

      // 终态已落库 → 先停心跳，再告诉客户端"这一轮结束"：
      // 顺序反了会留出"response 已 end、定时器又写一帧"的窗口（正是进程被杀的那个 bug）
      watchdog.stop()
      await this.host.agui.finish(response, run.id, conversation.id)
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
      /**
       * 这一轮**自己**已经烧掉的用量：从流里读（`output` 拿不到就是建流前失败，没有用量）。
       * 取消与失败都要把它记进账，否则刷新后这一轮的消耗凭空消失。
       */
      const ownUsage = turnOutput ? toUsageRecord(await readStreamUsage(turnOutput)) : null
      await finishFailedTurn(
        {
          runs: this.host.runs,
          timelines: this.host.timelines,
          logger: this.host.logger,
          cascadeStop: (runId, conversationId) =>
            cascadeStop(this.host.cascadeStopDeps, runId, conversationId),
          writeFallbackTitle: () =>
            writeFallbackTitle(this.host.titleDeps, conversation, input.message),
          /**
           * 失败 / 取消也要把"这一轮什么时候结束"发出去（底部时间靠它，否则只能等刷新）。
           *
           * **只在已经建流时才发**：建流前的失败（模型解析 / 附件 / 上下文）必须把错误码抛回 HTTP，
           * 提前写一帧会把响应头定成 200，客户端就再也看不到"去后台配模型"这类可行动的原因了
           * （`ai-stream-e2e` 的"建流前失败"用例就是守这条）。
           */
          ...(streamStarted
            ? {
                emitEnd: (chunk: unknown) =>
                  this.host.agui.emit({
                    runId: run.id,
                    threadId: conversation.id,
                    chunk,
                    response,
                  }),
              }
            : {}),
        },
        {
          kind: timedOut ? 'timeout' : canceled ? 'canceled' : 'failed',
          runId: run.id,
          conversationId: conversation.id,
          durationMs,
          reason,
          ...(timedOut ? { timeoutMs: this.host.config.firstTokenTimeoutMs } : {}),
          ...(canceled ? { operator: userId } : {}),
          ...(mapped ? { mapped } : {}),
          logEvent: timedOut
            ? 'ai.stream.first_token_timeout'
            : canceled
              ? 'ai.stream.canceled'
              : 'ai.stream.failed',
          writeTitle: true,
          clearActiveStream: true,
          skipErrorRow: streamError !== null,
          usage: ownUsage,
        },
      )

      /**
       * 响应头还没发 → 这一轮**根本没建流**（模型解析 / 附件读取 / 上下文组装失败）。
       * 此时必须把真实错误**抛回 HTTP 层**：控制器会把 3406 / 3311 这类具体错误码
       * 原样返回，前端 `onError` 能显示"去后台配模型"这种可行动的原因。
       * 若在这里吞掉并写一个结束帧，客户端只会看到"空回答"，而错误码永远传不出去。
       */
      if (!streamStarted) {
        throw mapped ?? error
      }

      // 失败也要给客户端一个明确收尾（错误本身已随 error chunk 下发）
      await this.host.agui.finish(response, run.id, conversation.id)
    } finally {
      watchdog.stop()
      try {
        if (unsubscribeStop) unsubscribeStop()
      } catch (error) {
        // 取消订阅失败无碍：那条订阅连接会随进程 / Redis 自然回收
        this.host.logger.warn('ai.stream.unsubscribe_failed', {
          runId: run.id,
          reason: error instanceof Error ? error.message : String(error),
        })
      }
      this.host.activeRuns.delete(run.id)
      // 通知"还在补发中的重连连接"：本轮结束了（同一条流协议里的结束标记）
      try {
        if (streamStarted && !response.writableEnded) {
          await this.host.agui.emit({
            runId: run.id,
            threadId: conversation.id,
            chunk: { type: STREAM_END_MARKER },
          })
        }
      } catch {
        // 广播失败无碍：补发连接会被客户端的 idle 处理或下一次刷新收敛
      }
      // 冲掉残余增量并停表：必须在 `clearRun` 之前（进度键没了，广播就找不到收件人）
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
      // 只有"确实建过流"才由这里收尾响应；没建流时留给 HTTP 错误处理器写 JSON 信封
      if (streamStarted) endSse(response)
    }
  }
}
