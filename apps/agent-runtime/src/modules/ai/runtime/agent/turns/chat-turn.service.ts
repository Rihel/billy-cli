import { Inject, Injectable } from '@nestjs/common'
import { RunStatus, type AgentChatDto, type AgentChatResultModel } from '@repo/shared'
import { AgentChatService } from '../chat.service.js'
import { prepareRuntime, prepareTurn } from '../turn-preparer.js'
import { finishFailedTurn, finishSucceededTurn } from '../turn-finalizer.js'
import { classifyModelError } from '../turn-errors.js'
import { STREAM_HEARTBEAT_MS } from '../turn-watchdog.js'
import { cascadeStop } from '../../run/cascade-stop.js'
import { writeFallbackTitle } from '../../conversation/first-turn-title.js'
import { notifyRunStarted } from '../../run/run-notify.js'
import { persistSteps, type StepLike } from '../step-persister.js'
import { rollUpUsage } from '../../run/usage-roller.js'
import { toUsageRecord, mergeUsage } from '../../run/usage.js'
import { AGENT_MAX_STEPS, AGENT_TOOL_CONCURRENCY } from '../../../foundation/constants.js'
import { memoryHistoryOptions } from '../../../adapters/mastra/agent-memory.js'

/**
 * 非流式入口（`POST /agent/chat`）。
 *
 * 与首轮/续跑/队列共用准备与收尾；差异只在 `agent.generate` 与不建流。
 */
@Injectable()
export class ChatTurnService {
  constructor(@Inject(AgentChatService) private readonly host: AgentChatService) {}

  async chat(userId: string, input: AgentChatDto, isAdmin = false): Promise<AgentChatResultModel> {
    const mastra = this.host.requireMastra()
    const conversation = await this.host.resolveConversation(userId, input)
    const definition = this.host.registry.resolve(input.agentKey ?? conversation.agentKey)

    const run = await this.host.startRun(conversation, definition.key, userId, 'user', {
      requestId: this.host.requestIdOf(input),
    })
    await this.host.registerInboundFiles(conversation, run.id, userId, isAdmin, input.attachments)
    await notifyRunStarted(this.host.runNotifyDeps, conversation.id, run.id, 'user')
    const startedAt = Date.now()

    // 心跳：**非流式路径也必须续租**，理由与流式那处逐字相同（见 `chatStream` 里的长注释）——
    // 看门狗判的是「还有没有人在管这一轮」（进程活着 = 有人管），不是「有没有产出」。
    // 这条路径上唯一的长 await 就是 `agent.generate()`：工具往返全在里面，模型思考期间不产任何东西，
    // 不续租就会被判成 3310 超时。而这里没有 SSE 兜着（离线脚本 / CLI / 服务端自调用都走
    // `POST /agent/chat`），一旦判了就是「进程还在跑、库里已标 failed」两份互相矛盾的真相。
    const heartbeat = setInterval(() => {
      void this.host.runs.touchHeartbeat(run.id).catch(() => undefined)
    }, STREAM_HEARTBEAT_MS)
    heartbeat.unref?.()

    try {
      const prepared = await prepareTurn(this.host.prepareDeps, {
        conversation,
        definition,
        run,
        userId,
        isAdmin,
        input,
        origin: 'user',
        writeUserMessage: true,
      })
      const { model, modelInstance, built, titlePromise } = prepared
      const { requestContext, memoryThread } = await prepareRuntime(this.host.prepareDeps, {
        conversation,
        definition,
        run,
        userId,
        isAdmin,
        model,
        origin: 'user',
        userMessage: input.message,
      })
      const agent = mastra.getAgent(definition.key)
      const result = await agent.generate(built.messages as never, {
        maxSteps: AGENT_MAX_STEPS,
        // 工具调用并发策略：只有真的调用了挂起类工具的那一步串行，其余按并发跑
        // （子 agent 的并行由此打开；同时跑几个由 AgentRunner 的闸门管，见 constants.ts）
        toolCallConcurrency: AGENT_TOOL_CONCURRENCY,
        requestContext,
        // 与流式同一口径：历史来自同一个 thread，预算按这一轮的窗口算
        memory: {
          ...memoryThread,
          options: memoryHistoryOptions(built.snapshot.windowTokens),
        },
        // 显式传模型实例：不依赖 Agent 上的动态 model（Mastra 自解析配置那一层曾丢过多模态，见 resolveModelInstance）
        model: modelInstance.mastraInstance as never,
        // 与流式同一口径：引擎 runId 由我们定、并回写到 `runs.engine_run_id`（durable 快照靠它认亲）
        runId: run.engineRunId,
        // 轮内预算：每一步前把工具结果的累计体积压回窗口预算内
        prepareStep: this.host.buildPrepareStep(built.snapshot.windowTokens),
      })

      // ④ 逐事件落时间线（保真：文本 / 推理 / 工具入参出参 / 每步用量）
      const steps = (result.steps ?? []) as unknown as StepLike[]
      const persisted = await persistSteps(
        { timelines: this.host.timelines },
        conversation.id,
        run.id,
        steps,
      )

      // ⑤ 记忆抽取仍在收尾（它要读完整一轮）；命名已与主回答并行跑完，这里只等它并账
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

      // ⑤ 收尾：终态 + 消耗（含子 agent 汇总与这次命名）+ 统计 + 会话累计 + 标题
      const usageBase = await rollUpUsage(
        this.host.runs,
        run.id,
        toUsageRecord(result.totalUsage ?? result.usage ?? null),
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
          emitUsage: async () => undefined,
        },
        {
          runId: run.id,
          conversationId: conversation.id,
          usage,
          stepCount: steps.length,
          toolCallCount: persisted.toolCallCount,
          durationMs,
          firstTokenMs: null,
          logEvent: 'ai.chat.succeeded',
          logFields: { agentKey: definition.key },
          skipActiveStream: true,
          skipUsageEvent: true,
        },
      )

      clearInterval(heartbeat)
      return {
        conversationId: conversation.id,
        runId: run.id,
        status: RunStatus.Succeeded,
        content: (result.text as string) ?? '',
        stepCount: steps.length,
        toolCallCount: persisted.toolCallCount,
        usage,
        durationMs,
      }
    } catch (error) {
      const mapped = classifyModelError(error)
      const durationMs = Date.now() - startedAt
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
          kind: 'failed',
          runId: run.id,
          conversationId: conversation.id,
          durationMs,
          reason: mapped.message,
          mapped,
          logEvent: 'ai.chat.failed',
          writeTitle: true,
          clearActiveStream: false,
        },
      )
      clearInterval(heartbeat)
      throw mapped
    }
  }
}
