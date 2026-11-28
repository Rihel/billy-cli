import { Inject, Injectable } from '@nestjs/common'
import { RunStatus } from '@repo/shared'
import type { AgentChatDto } from '@repo/shared'
import { AgentChatService } from '../chat.service.js'
import type { StreamResponseLike } from '../../stream/stream-response.js'
import { UI_STREAM_HEADERS, STREAM_END_MARKER, writeSse } from '../../stream/stream-response.js'
import { StreamRecorder } from '../../stream/stream-recorder.js'
import { TurnWatchdog } from '../turn-watchdog.js'
import { TurnChunkPump, type UiChunkLike } from '../turn-chunk-pump.js'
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
import { createLiveUsage } from '../../run/live-usage.js'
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
      const streamId = `${run.id}-${Date.now()}`
      await this.host.runs.setActiveStream(run.id, streamId)
      if (clientId) await this.host.streams.bindClient(run.id, clientId)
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
        { metas: this.host.toolMetas, isKnownTool: this.host.isKnownToolKey },
      )
      const messageIdRef: { value: string } = { value: '' }
      const pump = new TurnChunkPump({
        runId: run.id,
        conversationId: conversation.id,
        recorder,
        agui: this.host.agui,
        streams: this.host.streams,
        runs: this.host.runs,
        logger: this.host.logger,
        response,
        messageIdRef,
        onFirstToken: () => watchdog.markFirstTokenSeen(),
      })
      watchdog.startHeartbeat()
      // 跨副本停止：订阅本 run 的停止频道（请求落在别的副本时也停得掉）
      try {
        unsubscribeStop = await this.host.streams.subscribeStop(run.id, () => abort.abort())
      } catch (error) {
        this.host.logger.warn('ai.stream.stop_subscribe_failed', {
          runId: run.id,
          reason: error instanceof Error ? error.message : String(error),
        })
      }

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
      const output = await agent.stream(built.messages as never, {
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
        // 显式传模型实例：不依赖 Agent 上的动态 model（Mastra 自解析配置那一层曾丢过多模态，见 resolveModelInstance）
        model: modelInstance.mastraInstance as never,
        /**
         * **双方共用一个引擎 runId**：Mastra 的 durable 快照按这个 id 落库，
         * 而我们的存储适配层用 `engine_run_id` 找宿主行 —— id 对不上就丢快照（见 `startRun`）。
         */
        runId: run.engineRunId,
        closeOnSuspend: true,
        // 轮内预算：每一步前把工具结果的累计体积压回窗口预算内（与轮前压缩是两层）
        prepareStep: this.host.buildPrepareStep(built.snapshot.windowTokens),
      })
      // 子 agent 的实时明细**不走** Mastra 的静态子 agent 通道（我们没有静态子 agent）：
      // 由 `run-sub-agent` 工具经 `context.writer` 写成 `data-sub-agent*` 块进这条流，见 §3.14.5
      //
      // **轮内实时用量**（`data-step-usage`）：v6 UI 流本身不带 usage（适配器在 `finish-step` 处丢掉了），
      // 所以在这里挂一层原始流的 tee，每步结束补发一份累计值；收尾的 `data-run-usage` 仍是权威值。
      const uiStream = createLiveUsage({ runId: run.id, startedAt }).wrap(output)

      const recorded = (uiStream as unknown as ReadableStream<UiChunkLike>).pipeThrough(
        new TransformStream<UiChunkLike, UiChunkLike>({
          transform: async (chunk, controller) => {
            // 先给客户端，再落库：用户的体感不该被落库拖慢
            await pump.consume(chunk, (outgoing) => controller.enqueue(outgoing))
          },
        }),
      )

      // 手写流而不是用 `pipeUIMessageStreamToResponse`：要自己控制"什么时候结束响应"——
      // **收尾（终态 / 消耗 / 统计）落库之后才发 `RUN_FINISHED`**，于是客户端看到它
      // 就代表服务端已经落好终态（否则会出现"收到结束帧但查运行还是 running"的窗口）。
      response.writeHead(200, UI_STREAM_HEADERS)
      response.flushHeaders?.()
      streamStarted = true
      // 客户端断开是常态（刷新 / 换网络 / 关标签页）：不要让 socket 的 error 事件
      // 变成进程级未捕获异常（那会 `process.exit(1)`，把其它会话也一起带走）
      response.on?.('error', () => undefined)

      // 先把"这一轮的身份"发给客户端：**前端要靠它记住 runId**（停止与断线重连都只认 runId）。
      // 它走与业务片段**同一条记录 + 广播通道**，所以补发连接也一定会先拿到它。
      const runHead = {
        type: 'data-run',
        data: {
          runId: run.id,
          conversationId: conversation.id,
          agentKey: definition.key,
        },
      }
      pump.rev = await this.host.agui.emit({
        runId: run.id,
        threadId: conversation.id,
        chunk: runHead,
        response,
        messageIdRef,
      })

      const reader = recorded.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        // 客户端断开后**继续读**：这一轮的内容仍要落库 / 落 Redis，
        // 用户重新接回来（resume）时才能补发 —— 不能因为一次断线就把整轮丢掉。
        //
        // 响应体**不再承载业务内容**（main 只 `drain` 它，内容一律走定向广播）：
        // 逐 chunk 再序列化一遍是纯粹的写放大，早先每个 token 都要付一次。
        // 这个循环仍然必须读：它是驱动上面 transform（录制 + 发射）的泵。
        if (value.type === 'data-tool-call-suspended') {
          // 挂起事件到了就主动收流：Mastra 的挂起流不会再自己结束（它在等 resume），
          // 继续 read 会一直挂着，会话永远不释放。cancel 上游，下面按 suspended 收尾。
          // 不 cancel 上游：挂起后 Mastra 还要把嵌套 workflow 的快照补完整；
          // 直接断读会让 resume 拿到缺了嵌套 step input 的快照。
          break
        }
      }

      // 被中止时 Mastra 会**正常返回**（流被截断但不抛错）→ 必须自己判定"这不是成功，是取消"
      if (abort.signal.aborted) {
        await recorder.flushPending()
        // 首 token 超时也走 abort，但语义是"失败"不是"用户取消"（收尾分支据此分流）
        throw new Error(watchdog.timedOut ? 'first_token_timeout' : 'stream_aborted_by_user')
      }
      // 收尾前把没有 text-end 的残余内容也落库（防御性：正常结束一般不会有）
      await recorder.flushPending()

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
      await finishFailedTurn(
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
