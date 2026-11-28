import { Inject, Injectable, Optional } from '@nestjs/common'
import { AppLogger } from '@repo/kits'
import {
  RunStatus,
  estimateContentTokens,
  type AgentChatDto,
  type AgentRunStopResultModel,
  type ChatAttachmentModel,
} from '@repo/shared'
import type { Mastra } from '@mastra/core/mastra'
import { AgentConfig, type AgentConfig as AgentConfigValue } from '../../foundation/config.js'
import { createTaskId } from '../../engine/task-id.js'
import {
  AgentFailedError,
  AgentUnavailableError,
  ConversationBusyError,
  RunNotFoundError,
} from '../../foundation/errors.js'
import { AGENT_REGISTRY } from '../../domain/agents/registry.js'
import { MASTRA } from '../../adapters/mastra/ai.mastra.js'
import {
  AGENT_MEMORY,
  agentMemory as sharedAgentMemory,
} from '../../adapters/mastra/agent-memory.js'
import { type RuntimeModel } from '../../foundation/envelope.js'
import { RUNTIME_MODEL_RESOLVER, type RuntimeModelResolver } from '../model/model-resolver.js'
import type { AgentDefinition, AgentRegistry } from '../../domain/agents/types.js'
import { WorkspaceEnvironmentClient } from '../workspace/workspace-environment.client.js'
import { PROMPT_ENGINE, type PromptEngine } from '../../foundation/prompts/prompt.engine.js'
import { SkillLoader } from '../../tools/skills/index.js'
import { ToolRegistry } from '../../tools/engine/tool.registry.js'
import { REMOTE_TOOL_INVOKER, type RemoteToolInvoker } from '../../tools/engine/tool.ports.js'
import { GatewayToolCatalog } from '../model/gateway-capability-catalog.js'
import { ToolCallMetaStore } from '../../tools/engine/tool.meta.js'
import { ToolDiscoveryStore } from '../../tools/engine/tool-discovery.store.js'
import { MastraModelClient } from '../../engine/adapters/model-client.adapter.js'
import { EngineTelemetry } from '../../engine/engine-telemetry.js'
import type { ConversationEntity, ConversationRunQueueEntity, TimelineEntity } from '@repo/db'
import { AgentConversationService } from '../conversation/conversation.service.js'
import { AgentTitleService } from '../conversation/title.service.js'
import { ContextService } from '../context/context.service.js'
import { ChatAttachmentService, withUserContent } from '../attachments/chat-attachment.service.js'
import { ConversationRepository } from '../conversation/conversation.repository.js'
import { RunRepository } from '../run/run.repository.js'
import { ConversationRunQueue } from '../queue/run-queue.service.js'
import { RunStatusStream } from '../run/run-status.stream.js'
import { TimelineRepository } from '../run/timeline.repository.js'
import { FileService, type FileContext } from '../../domain/files/file.service.js'
import { AttachmentKeyPolicy } from '../attachments/attachment-key.js'
import { MemoryService } from '../../domain/memory/memory.service.js'
import { MemoryExtractorService } from '../../domain/memory/memory.extractor.service.js'
import { toRehydrateMessages } from '../../domain/memory/memory.rehydrate.js'
import { AgentStreamStore } from '../stream/stream-store.service.js'
import { AgUiEmitter } from '../stream/agui-emitter.js'
import { replayRun, type ReplayDeps } from '../stream/replay.js'
import type { TurnStreamDeps } from '../stream/turn-stream.js'
import { type QueuedAckDeps } from '../queue/queued-ack.js'
import {} from '../queue/queued-payload.js'
import { type RunNotifyDeps } from '../run/run-notify.js'
import { cascadeStop, type CascadeStopDeps } from '../run/cascade-stop.js'
import { type PrepareTurnDeps } from './turn-preparer.js'
import { fitMessagesToToolBudget } from '../context/turn-budget.js'
import { type FirstTurnTitleDeps } from '../conversation/first-turn-title.js'
import {
  snapshotRun,
  snapshotCurrentRun,
  type RunSnapshotDeps,
} from '../run/run-snapshot.service.js'
import { type RuntimeContextDeps } from '../context/runtime-context.builder.js'
import { UI_STREAM_HEADERS, type StreamResponseLike } from '../stream/stream-response.js'
import type {
  ApprovalPort,
  ContextAssembler,
  MemoryPort,
  RunRecorderFactory,
  StreamPublisher,
  ToolFace,
} from '../../engine/ports.js'
import {
  APPROVAL_PORT,
  CONTEXT_ASSEMBLER,
  MEMORY_PORT,
  RUN_RECORDER_FACTORY,
  STREAM_PUBLISHER,
  TOOL_FACE,
} from '../../engine/tokens.js'

/** 并发保护的唯一索引名（同一会话同时只允许一轮进行中） */
const ACTIVE_RUN_CONSTRAINT = 'uk_run_active_conversation'

/** PG 错误的最小结构（TypeORM 会把它放在 driverError 里） */
interface PgError {
  code?: string
  constraint?: string
  detail?: string
}

/**
 * 用户消息的落库载荷。
 *
 * 没有附件时形状与过去**逐字节一致**（`{ text }`）—— 历史数据与既有渲染路径不受影响；
 * 有附件才多一个 `attachments`（只存存储 key 与文件元数据，**不存文件内容**：
 * 图片转 base64 动辄几 MB，塞进 jsonb 会把这张审计表撑变形，回看历史时按 key 再解析即可）。
 */

/**
 * 一轮问答的编排（非流式；流式端点复用同一套落库与收尾逻辑）。
 *
 * 顺序（与设计文档 §3.11.6 的时序图一致）：
 *   建 run → 组装上下文（必要时压缩一次）→ 落用户消息 → 调模型 → 逐事件落时间线
 *   → 收尾（终态 + 消耗 + 会话累计 + 标题）
 *
 * 失败时：写失败原因（错误码 / 环节 / 详情）并落一条 `kind='error'` 时间线事件 —— 失败也要可复盘。
 */
@Injectable()
export class AgentChatService {
  constructor(
    @Inject(MASTRA) private readonly mastra: Mastra | null,
    @Inject(AGENT_REGISTRY) readonly registry: AgentRegistry,
    @Inject(AgentConfig) readonly config: AgentConfigValue,
    @Inject(AgentConversationService)
    readonly conversations: AgentConversationService,
    @Inject(ConversationRepository)
    readonly conversationRepo: ConversationRepository,
    @Inject(RunRepository) readonly runs: RunRepository,
    @Inject(TimelineRepository) readonly timelines: TimelineRepository,
    @Inject(ContextService) readonly context: ContextService,
    @Inject(ChatAttachmentService)
    private readonly attachments: ChatAttachmentService,
    @Inject(AgentStreamStore) private readonly streamStore: AgentStreamStore,
    @Inject(ToolRegistry) private readonly toolRegistry: ToolRegistry,
    @Inject(ToolCallMetaStore) readonly toolMetas: ToolCallMetaStore,
    @Inject(SkillLoader) private readonly skillLoader: SkillLoader,
    @Inject(RUNTIME_MODEL_RESOLVER) private readonly models: RuntimeModelResolver,
    @Inject(AppLogger) readonly logger: AppLogger,
    @Inject(PROMPT_ENGINE) private readonly prompts: PromptEngine,
    @Inject(AgentTitleService) private readonly titles: AgentTitleService,
    // 新增依赖放末尾：手工构造的测试/脚本按位置传参，插在中间会把后面全部错位
    @Inject(FileService) private readonly files: FileService,
    @Inject(AttachmentKeyPolicy) private readonly attachmentKeys: AttachmentKeyPolicy,
    // 手工构造（测试 / 脚本）不传时跳过长期记忆注入；生产由 `ai.module` 提供
    @Optional() @Inject(MemoryService) private readonly memory?: MemoryService,
    // 轮后抽取（同样只在生产注入；手工构造的测试 / 脚本不传就跳过）
    @Optional()
    @Inject(MemoryExtractorService)
    private readonly memoryExtractor?: MemoryExtractorService,
    // 生产由 `ai.module` 注入 Redis 实现；测试 / 脚本手构时缺省，回落到进程内单例
    @Optional() @Inject(AGENT_MEMORY) private readonly injectedMemory?: typeof sharedAgentMemory,
    // 会话 run 队列（异步子 agent 唤醒 / 用户消息排队）：测试 / 脚本不传时退化为"没有队列"
    @Optional() @Inject(ConversationRunQueue) readonly runQueue?: ConversationRunQueue,
    // 运行态事件（`conversation.run.started`，前端据此自动续流）：不传时跳过推流
    @Optional() @Inject(RunStatusStream) private readonly runEvents?: RunStatusStream,
    // 能力目录：首轮据此把内部服务能力写进系统指令、给子助手补工具面（测试不传则退回本地声明）
    @Optional() @Inject(GatewayToolCatalog) private readonly catalog?: GatewayToolCatalog,
    // 目录能力一律经网关执行；测试不传时目录能力会被跳过
    @Optional() @Inject(REMOTE_TOOL_INVOKER) private readonly remote?: RemoteToolInvoker | null,
    // 会话里通过 `tool-search` 搜到的外部工具（MCP / 手工登记）：子助手与主 agent 同一工具面
    @Optional()
    @Inject(ToolDiscoveryStore)
    private readonly discovery?: ToolDiscoveryStore,
    // 工作区执行环境（提示词「运行环境」段）；测试 / 脚本不传时整段省略（放末尾，别打乱位置参数）
    @Optional()
    @Inject(WorkspaceEnvironmentClient)
    private readonly workspaceEnvironment?: WorkspaceEnvironmentClient,
    // ── 引擎能力接缝（S1 适配器；手工构造 / 测试缺省时回落到原有具体服务）──
    @Optional() @Inject(CONTEXT_ASSEMBLER) private readonly contextAssembler?: ContextAssembler,
    @Optional() @Inject(STREAM_PUBLISHER) private readonly streamPublisher?: StreamPublisher,
    @Optional() @Inject(RUN_RECORDER_FACTORY) private readonly recorderFactory?: RunRecorderFactory,
    @Optional() @Inject(TOOL_FACE) private readonly toolFacePort?: ToolFace,
    @Optional() @Inject(MEMORY_PORT) private readonly memoryPort?: MemoryPort,
    @Optional() @Inject(APPROVAL_PORT) readonly approvalPort?: ApprovalPort,
    @Optional() @Inject(EngineTelemetry) readonly engineTelemetry?: EngineTelemetry,
  ) {
    this.agui = new AgUiEmitter(this.streams, this.logger)
  }

  /** 流接缝：生产走适配器，测试 / 脚本直接用具体存储 */
  get streams(): StreamPublisher {
    return this.streamPublisher ?? this.streamStore
  }

  /** 工具面接缝：生产走适配器，测试 / 脚本直接用注册机 */
  private get toolFace(): ToolFace {
    return this.toolFacePort ?? this.toolRegistry
  }

  /** AG-UI 发射器：事件编码 / 增量合并 / 输出记录 / 广播 */
  readonly agui: AgUiEmitter

  /** 准备阶段依赖（模型 / 上下文 / 快照 / 用户消息 / 信封 / thread） */
  get runNotifyDeps(): RunNotifyDeps {
    return { runEvents: this.runEvents ?? null, logger: this.logger }
  }

  get cascadeStopDeps(): CascadeStopDeps {
    return { runs: this.runs, runQueue: this.runQueue ?? null, logger: this.logger }
  }

  get streamDeps(): TurnStreamDeps {
    return {
      runs: this.runs,
      streams: this.streams,
      timelines: this.timelines,
      logger: this.logger,
      agui: this.agui,
      toolMetas: this.toolMetas,
      isKnownTool: this.isKnownToolKey,
    }
  }

  get queuedAckDeps(): QueuedAckDeps {
    return { streams: this.streams, logger: this.logger, agui: this.agui }
  }

  private get replayDeps(): ReplayDeps {
    return {
      runs: this.runs,
      conversations: this.conversations,
      streams: this.streams,
      timelines: this.timelines,
    }
  }

  get prepareDeps(): PrepareTurnDeps {
    return {
      models: this.models,
      runs: this.runs,
      timelines: this.timelines,
      toolFace: this.toolFace,
      skillLoader: this.skillLoader,
      titleDeps: this.titleDeps,
      runtimeContextDeps: this.runtimeContextDeps,
      buildContext: (
        conversationId,
        userId,
        definition,
        userMessage,
        model,
        attachments,
        internalNotice,
      ) =>
        this.buildContext(
          conversationId,
          userId,
          definition,
          userMessage,
          model,
          attachments,
          internalNotice,
        ),
      ensureThread: (conversationId, userId) => this.ensureAgentThread(conversationId, userId),
      rehydrateThread: (conversationId, userId) =>
        this.rehydrateThreadIfEmpty(conversationId, userId),
    }
  }

  get titleDeps(): FirstTurnTitleDeps {
    return {
      conversations: this.conversationRepo,
      titles: this.titles,
      logger: this.logger,
      runEvents: this.runEvents ?? null,
    }
  }

  private get snapshotDeps(): RunSnapshotDeps {
    return {
      runs: this.runs,
      conversations: this.conversations,
      streams: this.streams,
      timelines: this.timelines,
    }
  }

  private get summarizerDeps() {
    return { timelines: this.timelines, logger: this.logger }
  }

  get runtimeContextDeps(): RuntimeContextDeps {
    return {
      tools: this.toolRegistry,
      catalog: this.catalog ?? null,
      remote: this.remote ?? null,
      discovery: this.discovery ?? null,
      skills: this.skillLoader,
      prompts: this.prompts,
      workspace: this.workspaceEnvironment ?? null,
      timelines: this.timelines,
      logger: this.logger,
    }
  }

  /** 主 agent 的对话记忆（与 createMastra 共用同一个实例） */
  private get agentMemory(): typeof sharedAgentMemory {
    return this.injectedMemory ?? sharedAgentMemory
  }

  /**
   * 已知工具 = 本进程注册机 ∪ 网关目录。
   *
   * 目录能力（bash / file-* / credential-*）不在注册机里；只查注册机会把它们的所有拒绝
   * 一律标成 `unknown-tool`，时间线与模型都读不出真实原因（issue 11）。
   */
  isKnownToolKey = (toolKey: string): boolean =>
    this.toolFace.has(toolKey) || (this.catalog?.has(toolKey) ?? false)

  async ensureAgentThread(
    conversationId: string,
    userId: string,
  ): Promise<{ thread: string; resource: string }> {
    const existing = await this.agentMemory.getThreadById({ threadId: conversationId })
    if (!existing) {
      await this.agentMemory.createThread({
        threadId: conversationId,
        resourceId: userId,
        title: conversationId,
      })
    }
    return { thread: conversationId, resource: userId }
  }

  /**
   * 续跑前补齐 thread（设计 `docs/design/ai-memory.md` §4.4）。
   *
   * 为什么需要：thread 落 Redis 后，重启/换副本通常不丢；但 Redis 清空、过期清理、
   * 或者旧版本留下的空 thread 都会让 `resumeStream` 只剩工具状态、发不起下一次模型调用。
   * 这里用 `timelines` 里最近的**文本消息**回灌一份"对话骨架"——工具调用/结果由 durable
   * 快照负责，不回灌（回灌反而可能与快照打架）。
   *
   * 只在 thread 没有任何消息时执行；已有内容说明续跑所需的上下文还在。
   */
  async rehydrateThreadIfEmpty(conversationId: string, userId: string): Promise<number> {
    const recalled = await this.agentMemory.recall({ threadId: conversationId, perPage: 1 })
    if (recalled.messages.length > 0) return 0

    const thread = await this.agentMemory.getThreadById({ threadId: conversationId })
    if (!thread) {
      await this.agentMemory.createThread({
        threadId: conversationId,
        resourceId: userId,
        title: conversationId,
      })
    }

    const events = await this.timelines.listSince(conversationId, 0, 200, { rootOnly: true })
    const messages = toRehydrateMessages(events, conversationId, userId)
    if (messages.length === 0) return 0

    await this.agentMemory.saveMessages({ messages: messages as never })
    this.logger.warn('ai.memory.thread_rehydrated', { conversationId, count: messages.length })
    return messages.length
  }

  /** 本进程内活动运行的中止控制器（跨副本经 Redis 停止频道广播） */
  readonly activeRuns = new Map<string, AbortController>()

  /** 会话：给了 id 就校验归属；没给就新建 */
  async resolveConversation(userId: string, input: AgentChatDto): Promise<ConversationEntity> {
    if (input.conversationId) {
      const conversation = await this.conversations.requireOwned(userId, input.conversationId)
      // 会话级设置随每轮同步（多端一致性）：界面传了就以它为准
      if (input.fileAccess && conversation.fileAccess !== input.fileAccess) {
        await this.conversationRepo.setFileAccess(conversation.id, input.fileAccess)
        conversation.fileAccess = input.fileAccess
      }
      return conversation
    }
    const created = await this.conversations.create(userId, {
      agentKey: input.agentKey,
      // 只决定沙箱内的写权限；"要不要沙箱"是部署配置
      ...(input.fileAccess ? { fileAccess: input.fileAccess } : {}),
    })
    const entity = await this.conversationRepo.findEntity(created.id)
    if (!entity) throw new AgentFailedError('会话创建后立即读取失败')
    return entity
  }

  /**
   * 建立运行记录。
   *
   * 并发保护：同一会话已有进行中的一轮时，`uk_run_active_conversation` 会拒绝插入
   * → 转成 3306（**真相在数据库，不靠应用层"先查再写"**）。
   */
  /**
   * 入站附件登记 + 物化（best-effort）。
   *
   * 登记发生在附件归属校验之后（ChatAttachmentService 内部会再校验一次）；
   * 失败只记日志，不阻塞这一轮 —— 附件仍会喂给模型，文件树 / file-download 可以后续补。
   */
  async registerInboundFiles(
    conversation: ConversationEntity,
    runId: string,
    userId: string,
    isAdmin: boolean,
    attachments: AgentChatDto['attachments'],
  ): Promise<void> {
    if (!attachments || attachments.length === 0) return
    // 手工构造的旧测试可能没有这两个依赖；真实装配里一定在
    if (!this.files || !this.attachmentKeys) return
    // 先校验归属，再登记：伪造 key 不能进 ai_files（与附件读取同一道门）
    this.attachmentKeys.assertOwned(attachments.map((attachment) => attachment.key))
    const ctx: FileContext = {
      conversationId: conversation.id,
      ...(conversation.workspaceId ? { workspaceId: conversation.workspaceId } : {}),
      ...(conversation.workdir ? { workdir: conversation.workdir } : {}),
      userId,
      isAdmin,
      runId,
      toolCallId: null,
    }
    await this.files.registerInbound(ctx, attachments)
    await this.files.materializeInbound(ctx, attachments)
  }

  /** 入站请求 id：main 透传 `x-request-id`，经命令体带进来（可能没有） */
  requestIdOf(input: AgentChatDto): string | undefined {
    const value = (input as { requestId?: unknown }).requestId
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }

  async startRun(
    conversation: ConversationEntity,
    agentKey: string,
    userId: string,
    origin: 'user' | 'subagent' = 'user',
    options: { deferStart?: boolean; taskId?: string; requestId?: string } = {},
  ) {
    try {
      const taskId = options.taskId ?? createTaskId()
      const run = await this.runs.create(
        {
          conversationId: conversation.id,
          taskId,
          agentKey,
          status: RunStatus.Pending,
          triggeredBy: userId,
          origin,
          ...(options.requestId ? { requestId: options.requestId } : {}),
        },
        { notify: options.deferStart !== true },
      )
      /**
       * **把引擎 runId 定死成我们这一行的 id**，起跑时就回写。
       *
       * 为什么必须在这里定：durable 的快照落库是
       * `UPDATE runs SET snapshot ... WHERE engine_run_id = :runId` —— 找不到宿主就**丢掉快照**
       * （`ai.storage.snapshot_orphan_skipped`）。而引擎 runId 由 Mastra 生成、我们原本拿不到，
       * 于是**所有快照都被丢掉**：库里 60 条运行、只有 13 条（早期手工造的）有快照，
       * 启动恢复因此永远找不到"没跑完的" —— "崩溃后能续跑"这条线等于没通。
       *
       * 现在由我们生成并同时交给 Mastra（`agent.stream(..., { runId })`），
       * 双方用同一个 id，快照就能落到正确那一行上。
       */
      const engineRunId = `eng_${run.id}`
      // 排队调度要等队列项抢到才允许起跑（deferStart）；直接发起的对话照旧立刻 running
      if (!options.deferStart) await this.runs.markRunning(run.id, engineRunId)
      return { ...run, engineRunId }
    } catch (error) {
      // TypeORM 把 PG 的错误信息放在 `driverError` 里（顶层只有 message），两处都取一下
      const driver = (error as { driverError?: PgError }).driverError
      const top = error as PgError
      const code = driver?.code ?? top.code
      const constraint = driver?.constraint ?? top.constraint ?? ''
      const detail = driver?.detail ?? top.detail ?? ''
      if (
        code === '23505' &&
        (constraint === ACTIVE_RUN_CONSTRAINT || detail.includes(ACTIVE_RUN_CONSTRAINT))
      ) {
        throw new ConversationBusyError(conversation.id)
      }
      throw error
    }
  }

  /**
   * `prepareStep`：**每一步**开始前把工具结果的累计体积压回预算内（细节见 `turn-budget.ts`）。
   *
   * 为什么是"每步"而不是"轮前"：一轮里的工具往返是上下文暴涨的真正来源，
   * 而轮前压缩只在开头判定一次；等这一轮结束再压，钱已经烧掉了。
   * 只改"给模型的视图"，时间线里的出参仍由录制器全量落库。
   */
  buildPrepareStep(windowTokens: number) {
    const budgetChars = Math.max(
      256,
      Math.floor(windowTokens * this.config.contextToolResultTotalRatio * 2),
    )
    return (args: { messages?: unknown }) => {
      const result = fitMessagesToToolBudget(args?.messages, { budgetChars })
      if (result.trimmedCount === 0) return undefined
      this.logger.warn('ai.context.turn_trim', {
        budgetChars,
        trimmedCount: result.trimmedCount,
        beforeChars: result.beforeChars,
        afterChars: result.afterChars,
      })
      // Mastra 的 payload 类型是 MastraDBMessage[]；我们只按结构压结果，不改别的字段
      return { messages: result.messages as never }
    }
  }

  /**
   * 组装上下文（薄封装，便于以后在流式路径复用）。
   *
   * 附件在这里落地，顺序很关键：
   * 1. 先按存储 key 取回附件，拼出**当前用户消息**的多模态内容（图片 / 文件 / 内联文本）；
   * 2. 把这份内容的 token 成本交给 `ContextService` **参与裁剪与压缩的判断** ——
   *    不参与的话，一张图能让实际输入远超估算，我们会在"以为没超"的情况下把请求发出去挨上游 400；
   * 3. 组装完成后，把最后一条用户消息的 content 换成多模态内容（历史部分不受影响）。
   */
  async buildContext(
    conversationId: string,
    userId: string,
    definition: AgentDefinition,
    userMessage: string,
    model: RuntimeModel,
    /**
     * 本轮附件。
     *
     * 归属校验由 `ChatAttachmentService` 经 `AttachmentKeyPolicy` 在**读对象之前**完成
     * （它读的是请求上下文里的登录身份），这里不重复判。
     */
    attachments?: readonly ChatAttachmentModel[],
    /** 唤醒 run 的内部系统通知（给了就不写用户消息，模型输入的最后一跳是 system） */
    internalNotice?: string,
  ) {
    /**
     * 生产走上下文接缝（附件多模态 + 长期记忆 + 裁剪/压缩都在适配器里）；
     * 手工构造（测试 / 脚本）没注入时回落到下面的原有实现，行为逐字节一致。
     */
    if (this.contextAssembler) {
      return this.contextAssembler.assemble({
        conversationId,
        userId,
        agentKey: definition.key,
        modelId: model.modelRef,
        systemPrompt: definition.instructions,
        userMessage,
        ...(model.contextWindow ? { windowTokens: model.contextWindow } : {}),
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...(model.inputModalities ? { inputModalities: model.inputModalities } : {}),
        ...(internalNotice ? { internalNotice } : {}),
      })
    }

    const hasAttachments = Boolean(attachments && attachments.length > 0)
    const userContent = hasAttachments
      ? await this.attachments.buildUserContent(userMessage, attachments, model.inputModalities)
      : null

    // 长期记忆：按用户查好注入块（条数与 token 上限由 MemoryService 夹紧，context 只排版）
    const memoryBlock = this.memory ? await this.memory.collect(userId, definition.key) : null

    const built = await this.context.buildInput({
      conversationId,
      // 标识用 `<providerSlug>/<modelKey>`（ContextService 据此查窗口，查不到用兜底值）
      modelId: model.modelRef,
      systemPrompt: definition.instructions,
      userMessage,
      // 库里配过窗口就用它（实测值优先于 tokenlens 的估算）
      ...(model.contextWindow ? { windowTokens: model.contextWindow } : {}),
      ...(userContent ? { extraInputTokens: estimateContentTokens(userContent) } : {}),
      ...(memoryBlock ? { memory: memoryBlock } : {}),
      ...(internalNotice ? { internalNotice } : {}),
    })

    if (!userContent) {
      return built
    }
    /**
     * 把最后一条用户消息换成多模态内容。
     *
     * ⚠️ **别忘了 `agent.stream(..., { model })`**：不显式给模型实例的话，
     * 多模态内容曾在 Mastra 那一层被压平成纯字符串（图片静默丢失）。
     * 回归防线在 `ai-mastra-contract.test.ts` 的"durable 下的多模态"。
     */
    const injected = withUserContent(built.messages, userContent)
    return { ...built, messages: injected }
  }

  /**
   * 解析本轮模型（**唯一的模型来源**，§4.9）。
   *
   * 顺序：本轮显式指定（会话页选择器传 `modelId`）→ agent 声明的默认模型 → 库里第一个启用的。
   * **没有环境变量兜底**：一条都没有时抛 3406，让前端明确提示"先去后台配模型"。
   */
  async resolveRuntimeModel(
    definition: AgentDefinition,
    modelId?: string,
    attribution?: {
      runId: string
      conversationId: string
      identityType: 'user' | 'admin'
      identityId: string
    },
  ): Promise<RuntimeModel> {
    return this.models.resolveForRuntime(modelId ?? definition.model, attribution)
  }

  /**
   * 取"这一轮要用的**模型实例**"。
   *
   * 必须在调用 `agent.stream` / `agent.generate` 时显式传它：Agent 上挂的是**动态 model**
   * （每轮按信封求值），而 Mastra 在那条路径上会把多模态消息的 `content` 压平成纯字符串 ——
   * 图片被静默丢掉。详见 `toMastraModelInstance` 的注释与实测数据。
   */
  async resolveModelInstance(model: RuntimeModel): Promise<MastraModelClient> {
    return MastraModelClient.create(model)
  }

  /** 轮后记忆抽取：生产走接缝，手工构造回落到具体服务 */
  extractMemory(input: Parameters<MemoryExtractorService['maybeExtract']>[0]) {
    if (this.memoryPort) return this.memoryPort.extract(input)
    return this.memoryExtractor ? this.memoryExtractor.maybeExtract(input) : Promise.resolve(null)
  }

  /**
   * 流式一轮问答（`POST /agent/chat/stream`）。
   *
   * 与 {@link chat} 共用前半段（会话 / 运行 / 上下文 / 用户消息落库），
   * 差别在产出：这里把流写给客户端，同时**每个片段落三处**（时间线 / 输出记录 / 广播）。
   *
   * ## 终态保证（2026-10-18 修）
   *
   * `startRun` 之后的一切都在这一个 `try` 里：**解析模型、组装上下文、读附件、落用户消息、
   * 建 Redis 进度**这些「建流之前」的步骤同样可能失败（3406 没配模型 / 3311 附件读不回来 /
   * 3407 会话不合法…）。早先它们写在 `try` 外面，一失败就**只留下一条 `running` 的运行记录**：
   * 前端看不到任何错误，下一次发消息还会被部分唯一索引挡成 3306「该会话已有进行中的对话」，
   * 直到看门狗 60 秒后把它判超时。现在任何一步失败都会落终态（并写一条 `error` 时间线），
   * 会话立刻可以重试；**如果流还没建（响应头未发），错误原样抛回 HTTP 层**，
   * 前端 `onError` 能看到 3406 / 3311 这种具体原因，而不是一个空回答。
   *
   * ## 心跳为什么先续租、再写 ping（2026-10-18 修）
   *
   * 心跳回调里 `response.write(': ping')` 在客户端断开 / 响应已结束时**会抛
   * 「Connection is closed.」** —— 这是定时器里的异常，进程级 `uncaughtException` 会直接
   * `process.exit(1)`：表现为「聊着聊着服务重启了、正在跑的几轮全丢、再发消息 3306」。
   * 所以顺序改成**先 `touchHeartbeat`（保租约），再 best-effort 写 ping**；
   * 写失败只丢这一帧 SSE 注释，不影响运行，也不会把进程带走。
   */
  /**
   * 回答挂起中的一轮（`POST /agent/chat/resume`）。
   *
   * 与 {@link chatStream} 的关键区别：**不新建业务 run、不把答案写成用户消息、不重建上下文** ——
   * Mastra 已经通过 durable 快照把这一轮的模型消息、工具调用与挂起点存在 `runs.snapshot` 里；
   * 这里先把 `{ answers }` 交给 `agent.resumeStream()` 从工具处恢复，再另起一段新 engine run
   * （同一 memory thread + 一条只给模型看的"用户已回答"消息）把 agentic loop 推到最终回答。
   *
   * 为什么把续跑单独写一个入口：挂起期间用户可能刷新 / 换设备，甚至换一个副本；
   * 续跑请求必须能从库里的 run 重建，不能依赖"原来那个进程里的闭包"。
   */
  async stopRun(
    userId: string,
    input: string | { runId?: string; conversationId?: string },
  ): Promise<AgentRunStopResultModel> {
    // 兼容旧调用（直接传 runId 字符串）：内部 HTTP 已统一传对象
    const request = typeof input === 'string' ? { runId: input } : input
    const run = request.runId
      ? await this.runs.findEntity(request.runId)
      : request.conversationId
        ? await this.runs.findActive(request.conversationId)
        : null
    // 精确 runId 找不到：旧语义保留（调用方传错了）；按会话找不到：没有可停的轮，幂等成功
    if (!run) {
      if (request.runId) throw new RunNotFoundError(request.runId)
      return { stopped: true, injected: 'local' }
    }
    const runId = run.id
    await this.conversations.requireOwned(userId, run.conversationId)

    // 挂起中的一轮没有"本进程里的流"可 abort：直接把状态落成 canceled，释放会话。
    // 不处理的话，用户想放弃这一轮只能一直卡在 3306（该会话已有进行中的对话）。
    if (run.status === RunStatus.Suspended) {
      await this.runs.finish(run.id, {
        status: RunStatus.Canceled,
        ...(run.durationMs != null ? { durationMs: run.durationMs } : {}),
      })
      await cascadeStop(this.cascadeStopDeps, run.id, run.conversationId)
      return { stopped: true, injected: 'local' }
    }

    const controller = this.activeRuns.get(runId)
    if (controller) {
      controller.abort()
      // abort 后的收尾也会再级联一次（幂等）；这里先取消，避免"停止接口返回了、子还在跑"
      await cascadeStop(this.cascadeStopDeps, run.id, run.conversationId)
      return { stopped: true, injected: 'local' }
    }
    await this.streams.publishStop(runId)
    await cascadeStop(this.cascadeStopDeps, run.id, run.conversationId)
    return { stopped: true, injected: 'broadcast' }
  }

  /**
   * 断线重连（**不报 runId 的版本**，`GET /agent/run/stream?sinceRev=N`）：
   *
   * 页面刷新 / 换设备后，前端并不知道 runId（它只在流里的 `RUN_STARTED` 里给过一次）。
   * 与其让前端把它存进 localStorage（换设备就丢），不如按**登录用户**在库里找"当前进行中的那一轮"
   * —— 真相在 Postgres，浏览器只是个显示器。
   *
   * 传了 `conversationId` 就**只在该会话内**找（会话页必须传：否则切到已结束的会话时，
   * 会把另一个会话正在跑的流接进来）；不传则回退按用户找 —— 兼容还没有会话上下文的旧调用。
   *
   * 返回 false 表示当前没有进行中的运行 → 控制器回 204（客户端静默收尾）。
   */
  async resumeCurrentRun(
    userId: string,
    sinceRev: number | undefined,
    response: StreamResponseLike,
    conversationId?: string,
    clientId?: string,
  ): Promise<boolean> {
    const active = conversationId
      ? await this.runs.findActiveByConversation(userId, conversationId)
      : await this.runs.findActiveByUser(userId)
    if (!active) return false
    return this.resumeRun(userId, active.id, sinceRev, response, clientId)
  }

  /**
   * 断线重连（`GET /agent/run/:runId/stream?sinceRev=N`）：
   *
   * **不再整轮重放**（手册 §6）。两条腿：
   * - 快照：`buildRunSnapshot` 只给"已闭合 part"，合并成少量重放块；
   * - 增量：从 `sinceRev`（含）开始，先按 chunk 口径整形（回退到块开头 / 丢孤立 end /
   *   合并相邻增量），再编回 AG-UI 事件。
   *
   * 补发走**一次 pipeline**（1.5 万帧 ~3s → ~56ms），且与实时事件走同一条定向频道；
   * 本请求只发、不订阅（订阅自己会自激，2026-11-15 OOM 的根因）。
   *
   * 返回 false 表示"没有进行中的流" → 控制器回 204。
   */
  async resumeRun(
    userId: string,
    runId: string,
    sinceRev: number | undefined,
    response: StreamResponseLike,
    clientId?: string,
  ): Promise<boolean> {
    const run = await this.runs.findEntity(runId)
    if (!run) throw new RunNotFoundError(runId)
    // 归属校验（失败抛错）；补发本身不读会话内容
    await this.conversations.requireOwned(userId, run.conversationId)
    if (clientId) await this.streams.bindClient(run.id, clientId)

    /**
     * **Postgres 终态优先于 Redis 进度**：进程崩溃时旧进程没来得及删进度键
     * （TTL 6h），启动清理把 run 标成 `interrupted` 后，Redis 里可能仍写着 `running`。
     * 只看 Redis 会让客户端"接回"一条永远不会有新事件的死流（挂到超时）。
     */
    if (run.status !== RunStatus.Running && run.status !== RunStatus.Pending) {
      return false
    }

    const progress = await this.streams.readRun(runId)
    if (!progress || progress.status !== RunStatus.Running) return false

    response.writeHead(200, UI_STREAM_HEADERS)
    response.flushHeaders?.()
    // 断线后的补发连接同样可能随时消失：socket 的 error 事件不能变成进程级未捕获异常
    response.on?.('error', () => undefined)

    // 先合闸门再读记录：顺序反了，读快照到合闸门之间的实时事件会插到重放前面
    const replayStartedAt = Date.now()
    await this.streams.beginReplay(runId)
    try {
      const replayed = await replayRun(this.replayDeps, run, sinceRev, response)
      this.engineTelemetry?.replay(Date.now() - replayStartedAt, replayed)
      return replayed
    } finally {
      await this.streams.endReplay(runId)
    }
  }

  /** 正在跑的那一轮的已闭合内容快照（RunExecutor / controller 用） */
  async snapshotRun(userId: string, runId: string) {
    return snapshotRun(this.snapshotDeps, userId, runId)
  }

  async snapshotCurrentRun(userId: string, conversationId?: string) {
    return snapshotCurrentRun(this.snapshotDeps, userId, conversationId)
  }

  /** 补发主体（闸门内执行；只发不订阅） */
  /**
   * 队列项 → 真正的一轮（`dispatcher` 的唯一入口）。
   *
   * 两种来源：
   * - `user`：会话忙时排队的用户消息（时间线照常先写用户消息）；
   * - `subagent`：子 agent 完成唤醒（**不写用户消息**；先写系统卡，模型输入收尾是内部 system 通知）。
   *
   * 创建 run 是同步的（调用方要立刻拿到 runId 落 `queue.run_id`），之后的无头执行在后台跑，
   * 结果通过 `done` 返回：`succeeded/failed/canceled`。执行内部**不抛业务错**，失败已落 `runs`。
   */
  async enqueueUserMessage(
    conversation: ConversationEntity,
    input: AgentChatDto,
    isAdmin: boolean,
  ): Promise<ConversationRunQueueEntity> {
    if (!this.runQueue) throw new ConversationBusyError(conversation.id)
    return this.runQueue.enqueue({
      conversationId: conversation.id,
      source: 'user',
      payload: {
        message: input.message,
        isAdmin,
        ...(this.requestIdOf(input) ? { requestId: this.requestIdOf(input) } : {}),
        ...(input.modelId ? { modelId: input.modelId } : {}),
        ...(input.agentKey ? { agentKey: input.agentKey } : {}),
        ...(input.fileAccess ? { fileAccess: input.fileAccess } : {}),
        ...(input.attachments ? { attachments: input.attachments } : {}),
      },
    })
  }

  /** 排队应答：一帧 `data-queue` + 正常收尾（前端据此提示"已排队"，并等 `conversation.run.started`） */
  requireMastra(): Mastra {
    if (!this.mastra) throw new AgentUnavailableError()
    return this.mastra
  }
}

/** 时间线事件（仅用于类型收口） */
export type { TimelineEntity }

/**
 * 流式编排与停止 / 重连（挂在 `AgentChatService` 上，复用同一套会话、上下文、落库与收尾逻辑）。
 *
 * 关键点（设计文档 §5.3 / §3.10 / §3.13）：
 * - 流用 AI SDK 的 UI Message Stream 协议写给客户端（`useChat` 直接消费）；
 * - 每个片段**同时**落三处：时间线（真相）、Redis 输出记录（补发）、pub/sub（跨副本转发）；
 * - 心跳用 SSE 注释帧自己写（`@mastra/ai-sdk` 的 `withSseHeartbeat` 收的是 Web Response，这里是 Express）；
 * - 停止：本进程 abort + 跨副本经 Redis 频道广播；
 * - 重连：快照 + `sinceRev` 增量（不再整轮重放），没有进行中的流则回 204。
 */
export const STREAM_HEARTBEAT_MS = 15_000
export const STREAM_PROGRESS_THROTTLE_MS = 1_000
