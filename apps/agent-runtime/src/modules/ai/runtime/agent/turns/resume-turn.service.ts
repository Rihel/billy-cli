import { Inject, Injectable } from '@nestjs/common'
import {
  AppErrorCodes,
  RunErrorStage,
  RunStatus,
  TimelineKind,
  TimelineRole,
  type AgentChatResumeDto,
} from '@repo/shared'
import { AgentChatService } from '../chat.service.js'
import type { StreamResponseLike } from '../../stream/stream-response.js'
import { UI_STREAM_HEADERS, endSse, writeSse } from '../../stream/stream-response.js'
import { StreamRecorder } from '../../stream/stream-recorder.js'
import { TurnWatchdog } from '../turn-watchdog.js'
import { normalizeSuspendedChunk, toClientToolChunk, type UiChunkLike } from '../turn-chunk-pump.js'
import { finishSucceededTurn, finishSuspendedTurn } from '../turn-finalizer.js'
import {
  ModelNoResponseError,
  RunNotFoundError,
  RunNotSuspendedError,
} from '../../../foundation/errors.js'
import { AGENT_MAX_STEPS, AGENT_TOOL_CONCURRENCY } from '../../../foundation/constants.js'
import { memoryHistoryOptions } from '../../../adapters/mastra/agent-memory.js'
import { createLiveUsage } from '../../run/live-usage.js'
import { readStreamSteps, readStreamUsage } from '../../stream/stream-result.js'
import { toUsageRecord, mergeUsage } from '../../run/usage.js'
import { rollUpUsage } from '../../run/usage-roller.js'
import type { StepLike } from '../step-persister.js'
import { buildRuntimeContext, resolveSystemPrompt } from '../../context/runtime-context.builder.js'

/**
 * 续跑入口：挂起的一轮回答后从 durable 快照继续。
 *
 * 与首轮的差异是语义级的：不新建业务 run、不重建上下文、先恢复工具再起第二段 stream；
 * 因此单独成一个入口，而不是塞回首轮。
 */
@Injectable()
export class ResumeTurnService {
  constructor(@Inject(AgentChatService) private readonly host: AgentChatService) {}

  async resumeChat(
    userId: string,
    input: AgentChatResumeDto,
    response: StreamResponseLike,
    isAdmin = false,
    clientId?: string,
    onRunCreated?: (run: { id: string; conversationId: string; taskId: string | null }) => void,
  ): Promise<void> {
    const mastra = this.host.requireMastra()
    const run = await this.host.runs.findEntity(input.runId)
    if (!run) throw new RunNotFoundError(input.runId)
    const conversation = await this.host.conversations.requireOwned(userId, run.conversationId)
    if (run.status !== RunStatus.Suspended || !run.engineRunId) {
      throw new RunNotSuspendedError(run.id)
    }
    onRunCreated?.({ id: run.id, conversationId: conversation.id, taskId: run.taskId })
    if (clientId) await this.host.streams.bindClient(run.id, clientId)

    /** 取消整组回答：不带答案，只把"用户取消"这个结论交回工具 */
    const cancelled = input.cancelled === true
    const answers = input.answers ?? []
    await this.host.approvalPort?.resume({
      runId: run.id,
      cancelled,
      answerCount: answers.length,
    })
    const definition = this.host.registry.resolve(conversation.agentKey)
    const startedAt = Date.now()
    const abort = new AbortController()
    this.host.activeRuns.set(run.id, abort)

    let streamStarted = false
    /**
     * 实时用量的工厂：**在 try 外声明**，失败 / 取消收尾要靠它读"这一轮已经烧了多少"。
     * （成功轮从流里读得到，失败轮往往读不出，闭包里的累计值才是可靠来源。）
     */
    let liveUsage: ReturnType<typeof createLiveUsage> | null = null
    /** 看护：心跳续租（写 SSE 注释帧）+ 首 token 超时（与 chatStream 同一口径） */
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
      const model = await this.host.resolveRuntimeModel(definition, undefined, {
        runId: run.id,
        conversationId: conversation.id,
        identityType: isAdmin ? 'admin' : 'user',
        identityId: userId,
      })
      const modelInstance = await this.host.resolveModelInstance(model)

      // 挂起期间状态是 suspended；续跑开始先回到 running（占用会话，防止同会话另一轮插进来）
      await this.host.runs.markRunning(run.id, run.engineRunId)
      /**
       * 续跑也必须登记 Redis 输出记录：否则客户端断开 / 刷新后 `/agent/run/stream`
       * 找不到进度键，只能回 204 —— 服务端还在跑，页面却显示空闲。
       */
      const streamId = `${run.id}-${Date.now()}-resume`
      await this.host.runs.setActiveStream(run.id, streamId)
      await this.host.streams.startRun(run.id, {
        status: RunStatus.Running,
        stage: 'generating',
        streamId,
        rev: 0,
        step: 0,
      })

      const requestContext = await buildRuntimeContext(
        this.host.runtimeContextDeps,
        conversation.id,
        run.id,
        definition,
        userId,
        model,
        {
          ...(run.taskId ? { taskId: run.taskId } : {}),
          fileAccess: conversation.fileAccess,
          workspaceConversationId: conversation.rootConversationId ?? conversation.id,
          ...(conversation.workspaceId ? { workspaceId: conversation.workspaceId } : {}),
          abortSignal: abort.signal,
          systemPrompt: await resolveSystemPrompt(
            this.host.runtimeContextDeps,
            conversation,
            run.id,
            definition,
            userId,
            isAdmin,
          ),
          // 续跑与首轮同一身份口径：admin 的 skill-* 工具不能因为"续跑"而消失
          isAdmin,
        },
      )
      const agent = mastra.getAgent(definition.key)
      const memoryThread = await this.host.ensureAgentThread(conversation.id, userId)
      await this.host.rehydrateThreadIfEmpty(conversation.id, userId)
      /**
       * 轮内预算按**这一轮的窗口**算：优先用首轮落库的上下文快照（同一份判定），
       * 快照没有（旧数据）就现场解析一次。续跑的步数通常不多，但"套用首轮口径"
       * 能让同一条 run 的两段用同一个预算，不出现第二段突然收紧。
       */
      const windowTokens =
        (run.requestSnapshot?.context as { windowTokens?: number } | undefined)?.windowTokens ??
        this.host.context.resolveWindow(model.modelRef).windowTokens
      const runOptions = {
        runId: run.engineRunId,
        // 与 chatStream 同一口径：续跑必须给足步数。
        // 不传时 Mastra 默认 maxSteps=5 —— 续跑会在第 5 步悄悄结束，
        // 表现为"壳体建完就断了，要用户再发一句继续"（会话 rfitk3uq... 实测）。
        maxSteps: AGENT_MAX_STEPS,
        // 续跑后的下一段同样可能派子 agent：并发策略与主路径一致
        toolCallConcurrency: AGENT_TOOL_CONCURRENCY,
        requestContext,
        model: modelInstance.mastraInstance as never,
        abortSignal: abort.signal,
        memory: { ...memoryThread, options: memoryHistoryOptions(windowTokens) },
        savePerStep: true,
        // 轮内预算：与首轮同一口径
        prepareStep: this.host.buildPrepareStep(windowTokens),
      }
      watchdog.armFirstToken()
      const resumeOutput = await agent.resumeStream(cancelled ? { cancelled: true } : { answers }, {
        ...runOptions,
        ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      })

      response.writeHead(200, UI_STREAM_HEADERS)
      streamStarted = true
      watchdog.startHeartbeat()

      const recorder = new StreamRecorder(
        this.host.timelines,
        { conversationId: conversation.id, runId: run.id },
        {
          metas: this.host.toolMetas,
          isKnownTool: this.host.isKnownToolKey,
        },
      )

      /**
       * 续跑也要**实时用量**：接上挂起前已经记下的用量 / 步数 / 耗时，
       * 于是恢复后的第一份 `data-step-usage` 是"这一轮到目前为止"的累计，而不是从 0 重数。
       * 两段流（恢复工具 + 继续 loop 的新引擎 run）共用同一个计数器。
       */
      const live = createLiveUsage({
        runId: run.id,
        startedAt,
        modelRef: model.modelRef,
        baseUsage: (run.usage ?? null) as Record<string, unknown> | null,
        baseSteps: run.stepCount ?? 0,
        baseDurationMs: run.durationMs ?? 0,
      })
      liveUsage = live

      let suspendedAgain = false
      const messageIdRef: { value: string } = { value: '' }
      const consume = async (stream: unknown): Promise<void> => {
        const reader = (live.wrap(stream) as unknown as ReadableStream<UiChunkLike>).getReader()
        for (;;) {
          const next = await reader.read()
          if (next.done) break
          const chunk = next.value
          // `data-tool-call-suspended` 有两种：新的挂起（resumed=false）和续跑成功
          // （resumed=true）。后者只是同一个工具从挂起点继续，不能当成"又问了下一个问题"。
          const resumedEvent =
            chunk.type === 'data-tool-call-suspended' &&
            (chunk as { data?: { resumed?: boolean } }).data?.resumed === true
          if (chunk.type === 'data-tool-call-suspended' && !resumedEvent) suspendedAgain = true
          if (
            chunk.type === 'text-delta' ||
            chunk.type === 'reasoning-delta' ||
            chunk.type === 'tool-input-available'
          ) {
            watchdog.markFirstTokenSeen()
          }
          const recordedChunk = normalizeSuspendedChunk(chunk, run.id)
          const outgoing = toClientToolChunk(recordedChunk)
          await this.host.agui.emit({
            runId: run.id,
            threadId: conversation.id,
            chunk: outgoing,
            response,
            messageIdRef,
          })
          await recorder.consume(recordedChunk)
          if (suspendedAgain) break
        }
      }

      await consume(resumeOutput)
      /**
       * 挂起工具的"结果"由我们补一条时间线：Mastra 的 resume 流只发
       * `tool-call-resumed`，不会把 ask-user-questions 的出参再发一遍。
       * 没有这行，历史重建会把已回答的问题卡又当成待回答显示出来。
       */
      if (input.toolCallId) {
        const existing = await this.host.timelines.findToolOutput(conversation.id, input.toolCallId)
        if (existing === null) {
          await this.host.timelines.append({
            conversationId: conversation.id,
            runId: run.id,
            role: TimelineRole.Assistant,
            kind: TimelineKind.ToolResult,
            toolKey: 'ask-user-questions',
            toolCallId: input.toolCallId,
            payload: {
              output: cancelled ? { cancelled: true, answers: [] } : { answers },
            },
          })
        }
      }
      // resume 只恢复了工具；要继续 agentic loop，再起一段**新引擎 run**，
      // 复用同一个 memory thread。旧 engine run 已经结束，拿它调 stream 不会发起模型调用。
      // 旧引擎 run 可能还占着 agent 的 active stream 槽位；先放掉，否则新 stream 不发起模型调用。
      //
      // **只在这次续跑不会再挂起时才放**：`abortRunStream` 内部是
      // `abortRun(runId, pubsub, { fenceResume = true })`，语义是"abort 发生在挂起期间 →
      // 这个 suspension 永远不能恢复"（`resumeStream` 入口 `#throwIfRunAborted` 会直接抛）。
      // 续跑又挂了下一个问题时这条 engine run 仍是「可恢复的挂起点」，放掉就等于把
      // 第二次回答判死（run 标 failed 3302，用户再提交得 409）—— 会话 rj7w3stssee4eh2urzia 实测。
      // 「释放流槽位」与「放弃可恢复性」在 Mastra 里是两个操作，这里只在前者成立时才做。
      if (!suspendedAgain) agent.abortRunStream?.(run.engineRunId)
      const { runId: _finishedEngineRunId, ...continuationOptions } = runOptions
      const answerText = answers
        .map(
          (answer) =>
            `- ${answer.id}: ${Array.isArray(answer.value) ? answer.value.join('、') : answer.value}`,
        )
        .join('\n')
      const continuationMessage = cancelled
        ? '用户取消了这组问题的回答（选择不回答）。不要再重复提问；请基于已有信息继续推进，确实缺少关键信息时说明影响并给出可执行的下一步。'
        : `用户已回答：\n${answerText}\n\n请基于这些回答继续。`
      const output = suspendedAgain
        ? resumeOutput
        : await agent.stream([{ role: 'user', content: continuationMessage }], continuationOptions)
      if (!suspendedAgain) {
        const nextEngineRunId = (output as { runId?: string }).runId
        if (nextEngineRunId) await this.host.runs.attachEngineRun(run.id, nextEngineRunId)
        await consume(output)
      }
      await recorder.flushPending()

      const steps = (await readStreamSteps(output)) as unknown as StepLike[]
      const persisted = await recorder.finish(steps)
      // 上游失败时 AI SDK 只发 error chunk、不抛异常：抛出去交给下面的 catch 落 failed
      if (persisted.errorText) throw new Error(persisted.errorText)
      const priorUsage = (run.usage ?? null) as Record<string, unknown> | null
      const resumedUsage = await rollUpUsage(
        this.host.runs,
        run.id,
        toUsageRecord(await readStreamUsage(output)),
      )
      const usage = priorUsage
        ? (mergeUsage(priorUsage, resumedUsage) ?? resumedUsage)
        : resumedUsage

      // 续跑后模型又问了下一个问题：仍然停在 suspended，不能当成成功。
      if (suspendedAgain) {
        await finishSuspendedTurn(
          {
            runs: this.host.runs,
            streams: this.host.streams,
            logger: this.host.logger,
            agui: this.host.agui,
            approvalPort: this.host.approvalPort ?? null,
            telemetry: this.host.engineTelemetry ?? null,
          },
          {
            runId: run.id,
            conversationId: conversation.id,
            usage,
            stepCount: (run.stepCount ?? 0) + steps.length,
            toolCallCount: (run.toolCallCount ?? 0) + persisted.toolCallCount,
            durationMs: (run.durationMs ?? 0) + (Date.now() - startedAt),
            response,
            finishStream: true,
            // 前端已从工具挂起块知道"又挂起了"，不再重复发 data-run-suspended
            emitEvent: false,
            clearRun: true,
            logEvent: 'ai.stream.resumed_suspended',
          },
        )
        watchdog.stop()
        return
      }
      await finishSucceededTurn(
        {
          runs: this.host.runs,
          conversations: this.host.conversationRepo,
          logger: this.host.logger,
          streams: this.host.streams,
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
          stepCount: (run.stepCount ?? 0) + steps.length,
          toolCallCount: (run.toolCallCount ?? 0) + persisted.toolCallCount,
          durationMs: (run.durationMs ?? 0) + (Date.now() - startedAt),
          // 续跑同样带上模型：气泡里的「提供方 / 模型」不能因为续跑就空着
          model: { ref: model.modelRef, name: model.displayName },
          firstTokenMs: null,
          logEvent: 'ai.stream.resumed',
          logFields: { stepCount: steps.length },
          clearRun: true,
        },
      )

      watchdog.stop()
      await this.host.agui.finish(response, run.id, conversation.id)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      /**
       * 这一轮**自己的**用量：优先取流里的累计快照（续跑会跨两段流，闭包里的值是唯一的累计源）。
       * 拿不到才退回"只并子 agent"——不写 0，也不假装这一轮没花钱。
       */
      const ownUsage = liveUsage?.snapshot().usage ?? null
      const recordedUsage = await rollUpUsage(this.host.runs, run.id, ownUsage)
      if (watchdog.timedOut) {
        const mapped = new ModelNoResponseError(this.host.config.firstTokenTimeoutMs)
        await this.host.runs.finish(run.id, {
          status: RunStatus.Failed,
          usage: recordedUsage,
          errorCode: String(AppErrorCodes.ModelNoResponse),
          errorStage: RunErrorStage.Model,
          errorMessage: mapped.message,
          errorDetail: { raw: reason, timeoutMs: this.host.config.firstTokenTimeoutMs },
          durationMs: Date.now() - startedAt,
        })
        this.host.logger.error('ai.stream.resume_first_token_timeout', {
          runId: run.id,
          timeoutMs: this.host.config.firstTokenTimeoutMs,
        })
      } else if (abort.signal.aborted) {
        await this.host.runs.finish(run.id, {
          status: RunStatus.Canceled,
          usage: recordedUsage,
          durationMs: Date.now() - startedAt,
        })
        this.host.logger.log('ai.stream.resume_canceled', { runId: run.id })
      } else {
        await this.host.runs.finish(run.id, {
          status: RunStatus.Failed,
          usage: recordedUsage,
          errorCode: String(AppErrorCodes.AgentFailed),
          errorStage: RunErrorStage.Model,
          errorMessage: reason,
          durationMs: Date.now() - startedAt,
        })
        this.host.logger.error('ai.stream.resume_failed', { runId: run.id, reason })
      }
      await this.host.runs.setActiveStream(run.id, null)
      await this.host.streams.clearRun(run.id)
      /**
       * 续跑失败 / 取消同样要把**终态时刻**送出去（底部时间靠它）：
       * 只在已经建流时发；没建流就没人在听，发了也只是空转。
       */
      if (streamStarted) {
        await this.host.agui.emit({
          runId: run.id,
          threadId: conversation.id,
          chunk: {
            type: 'data-run-usage',
            data: {
              runId: run.id,
              usage: recordedUsage,
              finishedAt: new Date().toISOString(),
              durationMs: Date.now() - startedAt,
            },
          },
          response,
        })
      }
      if (!streamStarted) throw error
      await this.host.agui.finish(response, run.id, conversation.id)
    } finally {
      watchdog.stop()
      this.host.activeRuns.delete(run.id)
      // 冲掉残余增量再关响应（否则最后 ≤100ms 的正文会随连接一起丢）
      try {
        await this.host.agui.dispose(run.id)
      } catch {
        // 合并器收尾失败只影响最后一段增量，已闭合内容都在时间线里
      }
      if (streamStarted) endSse(response)
    }
  }

  /**
   * 停止某一轮：本进程直接 abort；不在本进程则广播（跨副本）。
   *
   * `runId` 与 `conversationId` 至少给一个：前端刷新 / 换设备后 `runId` 可能丢了，
   * 但「用户点了停止」必须生效 —— 按会话找当前进行中的那一轮兜底。
   */
}
