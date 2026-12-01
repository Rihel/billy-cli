import 'dotenv/config'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Db, IdGeneration, PubSub, RedisStore, setAuditUserProvider } from '@repo/kits'
import { RunStatus, TimelineKind, TimelineRole, agentStreamChannel } from '@repo/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ConversationEntity, RunEntity, TimelineEntity } from '@repo/db'
import { DEFAULT_AGENT_KEY, createAgentDefinitions } from '../src/modules/ai/domain/agents/index.js'
import { agentMemory } from '../src/modules/ai/adapters/mastra/agent-memory.js'
import { createMastra } from '../src/modules/ai/adapters/mastra/ai.mastra.js'
import { createAgentRegistry } from '../src/modules/ai/domain/agents/registry.js'
import { createPromptEngine } from '../src/modules/ai/foundation/prompts/index.js'
import { AgentTitleService } from '../src/modules/ai/runtime/conversation/title.service.js'
import { SkillLoader } from '../src/modules/ai/tools/skills/index.js'
import { RunSubAgentTool } from '../src/modules/ai/tools/builtin/subagent.tool.js'
import { PlannerStore, PlannerTools } from '../src/modules/ai/tools/builtin/planner/index.js'
import { AgentRunner } from '../src/modules/ai/runtime/agent/agent-runner.js'
import { AgentChatService } from '../src/modules/ai/runtime/agent/chat.service.js'
import { ChatTurnService } from '../src/modules/ai/runtime/agent/turns/chat-turn.service.js'
import { StreamTurnService } from '../src/modules/ai/runtime/agent/turns/stream-turn.service.js'
import { ResumeTurnService } from '../src/modules/ai/runtime/agent/turns/resume-turn.service.js'
import { STREAM_END_MARKER } from '../src/modules/ai/runtime/stream/stream-response.js'
import { toMastraSkills } from '../src/modules/ai/adapters/mastra/skill.adapter.js'
import { toMastraTools } from '../src/modules/ai/adapters/mastra/tool.adapter.js'
import { ToolGateway } from '../src/modules/ai/tools/engine/tool.gateway.js'
import { ToolRegistry } from '../src/modules/ai/tools/engine/tool.registry.js'
import { AgentConversationService } from '../src/modules/ai/runtime/conversation/conversation.service.js'
import { ConversationRepository } from '../src/modules/ai/runtime/conversation/conversation.repository.js'
import { ContextService } from '../src/modules/ai/runtime/context/context.service.js'
import { RunRepository } from '../src/modules/ai/runtime/run/run.repository.js'
import { AgentStreamStore } from '../src/modules/ai/runtime/stream/stream-store.service.js'
import { AgentMastraStore } from '../src/modules/ai/adapters/storage/agent-mastra-store.js'
import { TimelineRepository } from '../src/modules/ai/runtime/run/timeline.repository.js'
import {
  MOCK_ASK_MARKER,
  MOCK_ASK_TOOL,
  MOCK_ASK_TWICE_MARKER,
  MOCK_CHILD_TEXT,
  MOCK_DELEGATE_MARKER,
  MOCK_DELEGATE_PARALLEL_MARKER,
  MOCK_FINAL_TEXT,
  MOCK_PLAN_CREATE_TOOL,
  MOCK_PLAN_INITIAL,
  MOCK_SLOW_MARKER,
  MOCK_TITLE_TEXT,
  MOCK_UPSTREAM_ERROR_MARKER,
  MOCK_UPSTREAM_ERROR_TEXT,
  type MockModelServer,
  startMockModelServer,
} from './helpers/mock-model-server.js'
import { buildToolStackDeps } from './helpers/ai-tool-stack.js'
import {
  agUiEventToChunks,
  createAgUiDecodeState,
  encodeAgUiChunk,
  isAgUiEvent,
  type AgUiChunk,
  type AgUiEvent,
} from '@repo/shared'
import { STUB_IMAGE_BYTES, stubAttachments } from './helpers/attachments.js'

/**
 * 流式链路端到端：假模型 + 真实数据库 + **真实 Redis**，不需要外部密钥。
 *
 * 覆盖设计文档里几条硬要求：
 * - AG-UI 协议（响应头 / `data:` 事件 / `RUN_FINISHED`）；
 * - **每个 part 完成即落库**（刷新不丢内容）；
 * - 输出记录与运行中进度落在 Redis（跑完清进度）；
 * - 停止 = `canceled`（不是 failed）；
 * - 断线重连按 `sinceRev` 补发（快照 + 增量，不重跑），没有进行中的流时返回"无流"语义。
 */

const USER = 'user_ai_stream'
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379/15'

const silentLogger = {
  info: () => undefined,
  log: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
} as never

/** 补发/实时帧只走定向频道：HTTP 响应体是给控制器判状态用的空壳 */
const noopResponse = () => ({
  writeHead: () => undefined,
  flushHeaders: () => undefined,
  write: () => undefined,
  end: () => undefined,
  writableEnded: false,
  on: () => undefined,
})

/** 订阅某个 clientId 的频道，收集 runtime 发出的帧（等价于 main 侧连接） */
const collectFrames = async (clientId: string) => {
  const frames: Array<{ event: unknown; final: boolean }> = []
  const unsubscribe = await mainPubSub.subscribeAsync(agentStreamChannel(clientId), (payload) => {
    frames.push(payload as { event: unknown; final: boolean })
  })
  return {
    frames,
    text: () => frames.map((frame) => JSON.stringify(frame.event)).join(''),
    stop: () => unsubscribe(),
  }
}

let db: Db
let redis: RedisStore
let pubsub: PubSub
/** 模拟 main 侧：独立实例，否则帧会被 PubSub 的自回环过滤掉 */
let mainPubSub: PubSub
let streamStore: AgentStreamStore
let mock: MockModelServer
let chat: AgentChatService
let chatTurn: ChatTurnService
let streamTurn: StreamTurnService
let resumeTurn: ResumeTurnService
let mastra: Awaited<ReturnType<typeof createMastra>>
let conversations: AgentConversationService
let runs: RunRepository
let timelines: TimelineRepository
let http: Server
let httpBase: string
/** 测试配置：子 agent 字段必须给全（`undefined` 进 setTimeout 会立刻超时） */
const TEST_CONFIG = {
  model: 'mock/mock-model',
  apiKey: 'test-key',
  contextTriggerRatio: 0.7,
  contextTrimTargetRatio: 0.5,
  contextKeepRecentTurns: 3,
  contextToolResultMaxRatio: 0.1,
  contextFallbackWindow: 32_000,
  contextModelWindows: {},
  durableEnabled: false,
  heartbeatTimeoutMs: 60_000,
  runTimeoutMs: 60_000,
  watchdogIntervalMs: 30_000,
  multiInstance: false,
  subAgentMaxPerRun: 4,
  subAgentMaxDepth: 1,
  subAgentMaxSteps: 5,
  subAgentTimeoutMs: 60_000,
  // 命令执行（core bean `command`）：端到端要能真跑一条命令，这里给全部字段
} as never

const createdConversationIds: string[] = []
/** HTTP 处理器里逃逸出来的错误（诊断用） */
const serverErrors: unknown[] = []
/** 让下一轮"解析模型"失败（模拟 3406 / 库配置被删这类建流前错误） */
let failModelResolution = false

/** 轮询等待条件成立（收尾发生在响应结束之后的一瞬间，测试要等它） */
const waitFor = async (check: () => Promise<boolean>, timeoutMs = 3_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('等待超时：条件未在预期时间内成立')
}

/** 发一次流式请求，收集 SSE 原文 */
const postStream = async (
  body: Record<string, unknown>,
): Promise<{ status: number; headers: Headers; text: string }> => {
  const response = await fetch(`${httpBase}/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, headers: response.headers, text }
}

/** SSE 原文 → AG-UI 事件（忽略注释帧） */
const eventsOfSse = (sse: string): AgUiEvent[] =>
  sse
    .split('\n')
    .filter((line) => line.startsWith('data: {'))
    .flatMap((line) => {
      try {
        const parsed = JSON.parse(line.slice(6)) as unknown
        return isAgUiEvent(parsed) ? [parsed] : []
      } catch {
        return []
      }
    })

/** 从 `RUN_STARTED` 取应用会话 id（不拿"最近一条会话"，避免并行测试互相抢） */
const conversationIdOfSse = (sse: string): string | undefined =>
  eventsOfSse(sse).find((event) => event.type === 'RUN_STARTED')?.threadId

/**
 * 事件 → chunk（断言仍可以按旧的 chunk 口径写）。
 *
 * 状态贯穿整份 SSE：工具入参靠 `TOOL_CALL_ARGS` 累积，每个事件新建 state 就拼不出 input。
 */
const chunksOfSse = (sse: string): AgUiChunk[] => {
  const state = createAgUiDecodeState()
  return eventsOfSse(sse).flatMap((event) => agUiEventToChunks(event, state) as AgUiChunk[])
}

/** 从事件流里拼出正文（delta 是逐字的，不能直接对原文 toContain） */
const uiTextOfSse = (sse: string): string =>
  chunksOfSse(sse)
    .filter((chunk) => chunk.type === 'text-delta')
    .map((chunk) => String(chunk.delta ?? ''))
    .join('')

/** 种一条输出记录：chunk → AG-UI 事件 → appendEvent（与 runtime 发射口同一条路径） */
const appendChunks = async (runId: string, chunk: AgUiChunk): Promise<void> => {
  for (const event of encodeAgUiChunk(chunk, { threadId: '', runId })) {
    await streamStore.appendEvent(runId, event)
  }
}

/** 回答挂起的一轮（同样是 SSE，收完再断言） */
const postResume = async (
  body: Record<string, unknown>,
): Promise<{ status: number; text: string }> => {
  const response = await fetch(`${httpBase}/chat/resume`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, text: await response.text() }
}

beforeAll(async () => {
  mock = await startMockModelServer()

  db = new Db(
    {
      url: process.env.DB_URL!,
      sync: false,
      entities: [ConversationEntity, RunEntity, TimelineEntity],
    } as never,
    silentLogger,
  )
  await db.onApplicationBootstrap()

  // 模型解析替身：这些测试不走"从库里取模型"那条链路（那是 ai-model 模块测试的事），
  // 但编排层现在必须拿到一个解析结果 —— 给它一个恒定的 mock 模型即可
  const modelsStub = {
    resolveForRuntime: async () => {
      if (failModelResolution) throw new Error('模拟：库里没有可用模型')
      return {
        id: 'model_mock',
        modelRef: 'mock/mock-model',
        modelKey: 'mock-model',
        displayName: 'Mock 模型',
        baseURL: mock.baseURL,
        apiKey: 'test-key',
        contextWindow: null,
      }
    },
  } as never

  redis = new RedisStore(
    { url: REDIS_URL, keyPrefix: 'aitest:' } as never,
    new IdGeneration(),
    silentLogger,
  )
  await redis.onApplicationBootstrap()
  pubsub = new PubSub({ url: REDIS_URL } as never, new IdGeneration(), silentLogger)
  mainPubSub = new PubSub({ url: REDIS_URL } as never, new IdGeneration(), silentLogger)
  streamStore = new AgentStreamStore(redis, silentLogger, pubsub)

  const conversationRepo = new ConversationRepository(db)
  runs = new RunRepository(db, { changed: async () => {} })
  timelines = new TimelineRepository(db)

  // 子 agent 执行器（core bean `subagent` 依赖它）：配置必须给全子 agent 字段 + mock 的 baseURL
  const config = { ...TEST_CONFIG, baseURL: mock.baseURL } as never
  // 工具引擎装配（设计 §5.9）：插件链为空（e2e 只关心行为），依赖用测试替身
  const deps = buildToolStackDeps()
  const gateway = new ToolGateway(deps.config, silentLogger, [], deps.clock)
  // registry 与 runner 互相引用：给 runner 一个**延迟求值**的在册端口，避免装配成环
  let toolRegistry: ToolRegistry
  // `AgentRunner` 通过 ModuleRef **惰性**取注册机（构造期不依赖它，否则成环死锁）：
  // 测试给一个只实现 `get` 的替身，语义与生产一致
  const moduleRefPort = { get: () => toolRegistry } as never
  const runner = new AgentRunner(
    runs,
    timelines,
    config,
    silentLogger,
    deps.metas,
    moduleRefPort,
    conversationRepo,
  )
  // 工具组实例（唯一的工具来源）：与 `ai.module.ts` 的装配口径一致
  const plannerStore = new PlannerStore(timelines)
  toolRegistry = new ToolRegistry(
    [new RunSubAgentTool(runner, silentLogger), new PlannerTools(plannerStore)],
    gateway,
    deps.config,
  )
  const registry = createAgentRegistry(
    createAgentDefinitions(createPromptEngine(), toolRegistry),
    DEFAULT_AGENT_KEY,
  )
  const skillLoader = new SkillLoader(silentLogger)
  mastra = await createMastra({
    // 模型改为"按 envelope 里的模型"求值的动态参数；这些测试不验证选模型，给恒定 mock 模型
    resolveModel: () => ({ id: 'mock/mock-model', url: mock.baseURL, apiKey: 'test-key' }),
    definitions: registry.all(),
    resolveTools: (keys) => toMastraTools(toolRegistry.toolbox(keys), silentLogger),
    resolveSkills: async (names) => toMastraSkills(await skillLoader.resolve(names)),
    durableAgents: true,
    storage: new AgentMastraStore(db, silentLogger),
  })

  conversations = new AgentConversationService(
    conversationRepo,
    runs,
    timelines,
    registry,
    silentLogger,
  )
  const context = new ContextService(timelines, config, silentLogger)
  // 附件替身：e2e 不带附件，但构造器是位置参数，少一个会让后面整体错位
  const chatAttachments = stubAttachments(silentLogger)

  chat = new AgentChatService(
    mastra,
    registry,
    config,
    conversations,
    conversationRepo,
    runs,
    timelines,
    context,
    chatAttachments,
    streamStore,
    toolRegistry,
    deps.metas,
    skillLoader,
    modelsStub,
    silentLogger,
    createPromptEngine(),
    new AgentTitleService(createPromptEngine(), silentLogger),
  )
  chatTurn = new ChatTurnService(chat)
  streamTurn = new StreamTurnService(chat)
  resumeTurn = new ResumeTurnService(chat)

  // 真 HTTP 服务：让 `pipeUIMessageStreamToResponse` 走真实的 ServerResponse
  http = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk as Buffer))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
        string,
        unknown
      >
      const run =
        req.url === '/chat/resume'
          ? resumeTurn.resumeChat(USER, body as never, res)
          : streamTurn.chatStream(USER, body as never, res)
      void run.catch((error: unknown) => {
        serverErrors.push(error)
        if (!res.writableEnded) res.statusCode = 500
        res.end()
      })
    })
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  httpBase = `http://127.0.0.1:${(http.address() as AddressInfo).port}`

  setAuditUserProvider(() => USER)
})

afterAll(async () => {
  setAuditUserProvider(undefined)
  for (const id of createdConversationIds) {
    await db.dataSource.query('DELETE FROM timelines WHERE conversation_id = $1', [id])
    await db.dataSource.query('DELETE FROM runs WHERE conversation_id = $1', [id])
    await db.dataSource.query('DELETE FROM conversations WHERE id = $1', [id])
  }

  /**
   * 兜底：有些会话是经 HTTP / 流式端点建的、**没进 `createdConversationIds`** ——
   * 按测试用户再扫一遍。不扫的代价很实在：`DB_URL` 指向哪个库就往哪儿写，开发机上就是开发库，
   * 每跑一次测试都会多出一堆"看着像真会话"的假数据（还会出现在会话页侧栏里）。
   */
  for (const userId of [USER]) {
    await db.dataSource.query(
      'DELETE FROM timelines WHERE conversation_id IN (SELECT id FROM conversations WHERE user_id = $1)',
      [userId],
    )
    await db.dataSource.query(
      'DELETE FROM runs WHERE conversation_id IN (SELECT id FROM conversations WHERE user_id = $1)',
      [userId],
    )
    await db.dataSource.query('DELETE FROM conversations WHERE user_id = $1', [userId])
  }
  await new Promise<void>((resolve) => http.close(() => resolve()))
  await mainPubSub.onApplicationShutdown()
  await pubsub.onApplicationShutdown()
  await redis.onApplicationShutdown()
  await db.onApplicationShutdown()
  await mock.close()
})

describe('流式链路端到端（mock 模型 + 真实 DB + 真实 Redis）', () => {
  it('SSE 协议正确：响应头 / AG-UI 事件 / RUN_FINISHED，且内容逐段落库、收尾完整', async () => {
    const { status, headers, text } = await postStream({ message: '帮我看看待办' })
    expect(status).toBe(200)
    expect(headers.get('content-type')).toContain('text/event-stream')
    expect(headers.get('x-vercel-ai-ui-message-stream')).toBeNull()
    expect(text).toContain('data: ')
    expect(text).not.toContain('[DONE]')
    expect(text).toContain('"RUN_FINISHED"')
    // 运行边界显式：首帧 RUN_STARTED、末帧 RUN_FINISHED（不靠"流结束"表达）
    const eventTypes = eventsOfSse(text).map((event) => event.type)
    expect(eventTypes[0]).toBe('RUN_STARTED')
    expect(eventTypes.at(-1)).toBe('RUN_FINISHED')

    /**
     * **轮内实时用量**（2026-11-14）：每步模型调用结束就发一条 `data-step-usage`，
     * 前端右下角的"步 / 输入 / 输出 / 缓存命中"因此能边跑边涨，而不是等这一轮收尾（用户的反馈）。
     *
     * 这条断言顺带守住实时值的地基：Mastra 原始 `step-finish` 确实带这一步的 `output.usage`，
     * 而 v6 适配层会把它丢掉（见 `runtime/live-usage.ts` 的注释）—— 所以只能自己在原始流上取；
     * 收尾的 `data-run-usage` 仍然最后到、且是权威值（含命名调用的并账）。
     */
    const chunks = chunksOfSse(text)
    const liveUsages = chunks.filter((chunk) => chunk.type === 'data-step-usage')
    // 这个用例是两步（先 plan-create 再回答）：一步一条
    expect(liveUsages.length).toBeGreaterThanOrEqual(2)
    const lastLive = liveUsages.at(-1)?.data as
      | { stepCount?: number; usage?: Record<string, unknown> }
      | undefined
    expect(lastLive?.stepCount).toBe(2)
    // 与收尾口径同一套字段（token 在 `data.usage` 里），两步各命中 64 → 实时累计 128
    expect(lastLive?.usage).toMatchObject({
      inputTokens: expect.any(Number),
      outputTokens: expect.any(Number),
      cacheReadTokens: 128,
    })
    expect(text.lastIndexOf('"data-step-usage"')).toBeLessThan(text.indexOf('"data-run-usage"'))

    // 会话与运行（从库里反查）
    const conversation = await conversations.list(USER, { page: 1, size: 1, includeDeleted: false })
    const conversationId = conversation.items[0].id
    createdConversationIds.push(conversationId)

    const run = await runs.findActive(conversationId)
    // 跑完就不该再有"进行中"的运行
    expect(run).toBeNull()

    const page = await timelines.list({ conversationId, page: 1, size: 200 })
    const kinds = page.items.map((item) => item.kind)
    expect(kinds).toContain(TimelineKind.Text)
    expect(kinds).toContain(TimelineKind.ToolCall)
    expect(kinds).toContain(TimelineKind.ToolResult)
    expect(kinds).toContain(TimelineKind.Step)
    // 流式链路同样把 `plan-create` 的出参落成 `plan` 事件（与工具结果同一套保真口径）
    expect(kinds).toContain(TimelineKind.Plan)
    const planRow = page.items.find((item) => item.kind === TimelineKind.Plan)
    expect(planRow?.payload).toMatchObject({ revision: 1, goal: MOCK_PLAN_INITIAL.goal })
    // 工具结果行也要认得出是哪个工具：AI SDK 的结果片段不带工具名（只有 toolCallId），
    // 录制器必须用入参那一步记下的名字补上（否则审计与 `plan` 识别都会失效）
    expect(page.items.find((item) => item.kind === TimelineKind.ToolResult)?.toolKey).toBe(
      MOCK_PLAN_CREATE_TOOL,
    )

    // 助手文本与工具结果都完整落库
    const assistantText = page.items
      .filter((item) => item.kind === TimelineKind.Text && item.role === 'assistant')
      .map((item) => String(item.payload?.text ?? ''))
      .join('')
    expect(assistantText).toContain(MOCK_FINAL_TEXT)

    const runRow = await db.dataSource.query<
      {
        id: string
        status: string
        usage: unknown
        engine_run_id: string | null
        snapshot: unknown
        first_token_ms: number | null
        duration_ms: number | null
        request_snapshot: Record<string, unknown> | null
      }[]
    >(
      `SELECT id, status, usage, engine_run_id, snapshot, first_token_ms, duration_ms, request_snapshot
       FROM runs WHERE conversation_id = $1`,
      [conversationId],
    )
    expect(runRow[0]?.status).toBe(RunStatus.Succeeded)
    /**
     * **引擎 runId 必须回写、快照必须落库**（2026-10-07 修的洞）。
     *
     * 曾经这两个字段一直是空的：`runs.engine_run_id` 没人写，而快照落库是
     * `UPDATE runs SET snapshot ... WHERE engine_run_id = :runId` —— 找不到宿主就**丢掉快照**，
     * 于是"崩溃后从快照续跑"这条线**从未真正生效**（库里 60 条运行只有 13 条早期手工造的带快照）。
     * 现在引擎 runId 由我们生成（`eng_<runId>`）并同时交给 Mastra，两边对得上。
     */
    expect(runRow[0]?.engine_run_id).toBe(`eng_${runRow[0]?.id}`)
    // 快照是否真的落库由 `ai-storage-recovery.test.ts` 专门验（那里的装配开了 durable；这个 e2e 没开）
    expect(runRow[0]?.usage).toBeTruthy()
    // 缓存命中**必须落到库里**（Mastra 放在顶层 `cachedInputTokens`，早先只读嵌套字段 → 永远是 null，
    // 用户看到"缓存命中没数"；mock 的 `prompt_tokens_details.cached_tokens = 64` 就是为这条链路加的）。
    // 数值口径：本轮是**两步**流程（先 plan-create 再回答）= 两次模型调用，mock 每次命中 64，
    // Mastra 把两次**累加**成 128；再加上**首轮自动命名**那次隔离调用（同样是 64）→ 192。
    // 命名调用**并进这一轮的 usage**（`runs.usage` 的语义就是"这一轮花掉的钱"，见设计文档 §4.10.1）。
    // 精确的字段优先级（顶层 64 胜过嵌套）由 `ai-usage.test.ts` 的纯函数单测钉住。
    expect(runRow[0]?.usage).toMatchObject({ cacheReadTokens: 192 })

    /**
     * **观测三件套（2026-10-29 加）**：首 token 耗时 / 输入快照 / 进度+耗时列。
     *
     * 曾经 `runs.first_token_ms` 全库为空（代码里没有任何写入点）、快照只在成功收尾时写、
     * 步与工具的耗时只躺在 `payload.outcome` 里 —— 于是"慢在哪一层"永远查不出来。
     */
    expect(typeof runRow[0]?.first_token_ms).toBe('number')
    expect(runRow[0]?.first_token_ms as number).toBeGreaterThanOrEqual(0)
    expect(typeof runRow[0]?.duration_ms).toBe('number')
    // 快照里要有模型与上下文取舍（失败轮也会写，这里先钉成功路径）
    expect(runRow[0]?.request_snapshot).toMatchObject({
      agentKey: DEFAULT_AGENT_KEY,
      params: { maxSteps: expect.any(Number) },
    })
    expect(runRow[0]?.request_snapshot?.context).toBeTruthy()

    // 步耗时与工具耗时落到列上（不是只留在 payload.outcome）
    const stepRow = page.items.find((item) => item.kind === TimelineKind.Step)
    expect(typeof stepRow?.durationMs).toBe('number')
    expect(stepRow?.durationMs as number).toBeGreaterThanOrEqual(0)
    // 工具耗时要靠网关的审计旁证（这个 e2e 刻意不装插件，见装配处的 `new ToolGateway(..., [])`），
    // 因此"耗时落列 + 拒绝分桶"由 `ai-stream-recorder-observability.test.ts` 用 meta 替身钉住
    expect(
      page.items.filter((item) => item.kind === TimelineKind.ToolResult).map((item) => item.state),
    ).toContain('output-available')
  })

  it('首轮自动命名：与主回答**并行**跑，回答收尾时库里已是模型起的名', async () => {
    const { status, text } = await postStream({ message: '帮我看看最近有哪些待办' })
    expect(status).toBe(200)

    // 命名不再挂在收尾里（那条 `data-conversation-title` 也随之取消），所以从 `RUN_STARTED` 取会话 id
    const conversationId = conversationIdOfSse(text)
    expect(conversationId).toBeTruthy()
    if (conversationId) createdConversationIds.push(conversationId)

    // 命名与主回答并行：答案出完时标题早就是模型名了，兜底名只在这之前短暂存在
    const rows = await db.dataSource.query<{ title: string }[]>(
      'SELECT title FROM conversations WHERE id = $1',
      [conversationId],
    )
    expect(rows[0]?.title).toBe(MOCK_TITLE_TEXT)
  })

  it('子 agent 的实时明细走**同一条流**（data-sub-agent 状态块 + data-sub-agent-delta 增量块）', async () => {
    const before = mock.requests.length
    const { status, text } = await postStream({ message: `流式统计 ${MOCK_DELEGATE_MARKER}` })
    expect(status).toBe(200)

    // ① 状态块：带 id（= 子 run id），前端按 id 归并出"这个子助手当前什么样"
    const allChunks = chunksOfSse(text)
    const stateFrames = allChunks.filter((chunk) => chunk.type === 'data-sub-agent') as Array<{
      id?: string
      data?: Record<string, unknown>
    }>
    expect(stateFrames.length).toBeGreaterThan(0)
    const childRunId = stateFrames[0].id
    expect(childRunId).toBeTruthy()
    expect(stateFrames.some((frame) => frame.data?.status === 'running')).toBe(true)
    expect(stateFrames.some((frame) => frame.data?.status === 'succeeded')).toBe(true)
    // 收尾的那一块带上结论与消耗（前端不必再查库就能显示）
    const finished = stateFrames.find((frame) => frame.data?.status === 'succeeded')
    expect(String(finished?.data?.result)).toContain(MOCK_CHILD_TEXT)
    expect(finished?.data?.usage).toBeTruthy()

    // ② 增量块：**不带 id**（AI SDK 的 data part 按 id 归并，同 id 会互相覆盖 —— 增量必须一块一个）
    const deltaFrames = allChunks.filter(
      (chunk) => chunk.type === 'data-sub-agent-delta',
    ) as Array<{
      id?: string
      data?: Record<string, unknown>
    }>
    expect(deltaFrames.length).toBeGreaterThan(0)
    expect(deltaFrames.every((frame) => frame.id === undefined)).toBe(true)
    const streamed = deltaFrames.map((frame) => frame.data?.text ?? '').join('')
    // 子助手的结论文本**逐段**流过来了（不是最后一次性出现）
    expect(streamed).toContain(MOCK_CHILD_TEXT)
    expect(deltaFrames.some((frame) => frame.data?.kind === 'reasoning')).toBe(false)

    // ③ 子 agent 那一轮确实被调用了（系统提示词里带 [child] 标记）
    const childRequest = mock.requests
      .slice(before)
      .find((body) => JSON.stringify(body.messages ?? []).includes('[child]'))
    expect(childRequest).toBeDefined()
  }, 30_000)

  it('跑完后：进度键被清掉（输出记录仍在，供刚断线的客户端补发）', async () => {
    const conversation = await conversations.create(USER, {})
    createdConversationIds.push(conversation.id)
    await postStream({ conversationId: conversation.id, message: '再问一次' })

    if (serverErrors.length > 0) throw new Error(`流式处理器抛错：${String(serverErrors[0])}`)
    const finishedRun = await db.dataSource.query<{ id: string }[]>(
      'SELECT id FROM runs WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1',
      [conversation.id],
    )
    const runId = finishedRun[0].id
    await waitFor(async () => (await streamStore.readRun(runId)) === null)
    expect(await streamStore.readRun(runId)).toBeNull()
    expect((await streamStore.readAllEvents(runId)).length).toBeGreaterThan(0)
  })

  it('停止：运行中的一轮被中断 → 状态是 canceled（不是 failed）', async () => {
    const conversation = await conversations.create(USER, {})
    createdConversationIds.push(conversation.id)

    // 慢速流：留出可打断的窗口
    const pending = postStream({
      conversationId: conversation.id,
      message: `慢一点 ${MOCK_SLOW_MARKER}`,
    })
    await new Promise((resolve) => setTimeout(resolve, 200))

    const active = await runs.findActive(conversation.id)
    expect(active).not.toBeNull()

    const result = await chat.stopRun(USER, active!.id)
    expect(result.stopped).toBe(true)
    const slowResponse = await pending
    if (serverErrors.length > 0) {
      throw new Error(`流式处理器抛错：${String(serverErrors[0])}`)
    }
    expect(slowResponse.status).toBe(200)

    const readStatus = async (): Promise<string | undefined> => {
      const rows = await db.dataSource.query<{ status: string }[]>(
        'SELECT status FROM runs WHERE id = $1',
        [active!.id],
      )
      return rows[0]?.status
    }
    await waitFor(async () => (await readStatus()) !== RunStatus.Running)
    expect(await readStatus()).toBe(RunStatus.Canceled)

    // 时间线留下"谁停的、为什么"（审计证据）
    const statusRows = await db.dataSource.query<{ payload: Record<string, unknown> }[]>(
      "SELECT payload FROM timelines WHERE run_id = $1 AND kind = 'status'",
      [active!.id],
    )
    expect(statusRows.some((item) => item.payload?.reason === 'user_stopped')).toBe(true)
  })

  it('重连补发：按 sinceRev 补发（快照 + 增量），遇到 RUN_FINISHED 就收尾（不重跑）', async () => {
    // 手工种一次"正在跑"的运行 + 两条输出记录 + 结束标记，确定性地验证补发逻辑
    const conversation = await conversations.create(USER, {})
    createdConversationIds.push(conversation.id)
    const run = await runs.create({
      conversationId: conversation.id,
      agentKey: DEFAULT_AGENT_KEY,
      status: RunStatus.Running,
    })
    await streamStore.startRun(run.id, { status: RunStatus.Running, stage: 'generating' })
    await appendChunks(run.id, { type: 'text-delta', id: 't1', delta: '补发1' })
    await appendChunks(run.id, { type: 'text-delta', id: 't1', delta: '补发2' })
    await appendChunks(run.id, { type: STREAM_END_MARKER })

    // 补发帧走定向频道（由 main 侧订阅），HTTP 响应体不再承载内容
    const sink = await collectFrames('client_resume_1')
    const resumed = await chat.resumeRun(USER, run.id, 0, noopResponse(), 'client_resume_1')
    expect(resumed).toBe(true)
    // 帧经 Redis 回到订阅方是异步的：等它到齐再断言
    await waitFor(async () => sink.frames.some((frame) => frame.final))
    expect(sink.text()).toContain('补发1')
    expect(sink.text()).toContain('补发2')
    expect(sink.frames.at(-1)?.final).toBe(true)
    sink.stop()

    await runs.finish(run.id, { status: RunStatus.Interrupted })
    await streamStore.clearRun(run.id)
  })

  it('快照补发：已闭合内容进快照，未闭合 part 从 sinceRev 接上（不整轮重放）', async () => {
    const conversation = await conversations.create(USER, {})
    createdConversationIds.push(conversation.id)
    const run = await runs.create({
      conversationId: conversation.id,
      agentKey: DEFAULT_AGENT_KEY,
      status: RunStatus.Running,
    })
    await streamStore.startRun(run.id, { status: RunStatus.Running, stage: 'generating' })
    await appendChunks(run.id, { type: 'start', messageId: 'msg_snapshot' })
    await appendChunks(run.id, { type: 'text-start', id: 'text-1' })
    await appendChunks(run.id, { type: 'text-delta', id: 'text-1', delta: '已完成正文' })
    await appendChunks(run.id, { type: 'text-end', id: 'text-1' })
    await appendChunks(run.id, { type: 'reasoning-start', id: 'reason-1' })
    await appendChunks(run.id, { type: 'reasoning-delta', id: 'reason-1', delta: '还在想' })

    const sink = await collectFrames('client_snapshot_1')
    const resumed = await chat.resumeRun(USER, run.id, 0, noopResponse(), 'client_snapshot_1')
    expect(resumed).toBe(true)
    await waitFor(async () =>
      sink.frames.some(
        (frame) =>
          (frame.event as { type?: string; type?: string } | undefined)?.type ===
          'REASONING_MESSAGE_CONTENT',
      ),
    )

    const events = sink.frames.map((frame) => frame.event as { type?: string })
    // 首帧是运行身份（手册 §8 坑 11），消息头紧随其后
    expect(events[0]?.type).toBe('RUN_STARTED')
    expect(events[1]?.type).toBe('CUSTOM')
    // 已闭合的正文只发一次（快照），未闭合的推理从自己的 start 接上
    expect(events.filter((event) => event.type === 'TEXT_MESSAGE_CONTENT')).toHaveLength(1)
    expect(events.filter((event) => event.type === 'TEXT_MESSAGE_START')).toHaveLength(1)
    expect(events.filter((event) => event.type === 'REASONING_MESSAGE_START')).toHaveLength(1)
    expect(sink.text()).toContain('已完成正文')
    expect(sink.text()).toContain('还在想')
    sink.stop()

    await runs.finish(run.id, { status: RunStatus.Interrupted })
    await streamStore.clearRun(run.id)
  }, 30_000)

  it('快照从时间线构建：输出记录被裁剪也不丢消息 id 与已闭合正文', async () => {
    const conversation = await conversations.create(USER, {})
    createdConversationIds.push(conversation.id)
    const run = await runs.create({
      conversationId: conversation.id,
      agentKey: DEFAULT_AGENT_KEY,
      status: RunStatus.Running,
    })
    await timelines.append({
      conversationId: conversation.id,
      runId: run.id,
      messageId: 'msg_from_timeline',
      role: TimelineRole.Assistant,
      kind: TimelineKind.Text,
      payload: { text: '时间线里的已闭合正文' },
    })
    await streamStore.startRun(run.id, { status: RunStatus.Running, stage: 'generating' })
    // 模拟输出记录已被头部裁剪：下一个 rev 从 100 开始
    await redis.set(`agent:stream:${run.id}:rev`, '99')
    await appendChunks(run.id, { type: 'text-delta', id: 'open-1', delta: '还在流的部分' })

    const sink = await collectFrames('client_timeline_snapshot')
    const resumed = await chat.resumeRun(
      USER,
      run.id,
      0,
      noopResponse(),
      'client_timeline_snapshot',
    )
    expect(resumed).toBe(true)
    await waitFor(async () =>
      sink.frames.some(
        (frame) => (frame.event as { type?: string } | undefined)?.type === 'TEXT_MESSAGE_CONTENT',
      ),
    )

    const events = sink.frames.map((frame) => frame.event as Record<string, unknown>)
    const start = events.find(
      (event) => event.type === 'CUSTOM' && event.name === 'agent.message',
    ) as { value?: { messageId?: string } } | undefined
    expect(start?.value?.messageId).toBe('msg_from_timeline')
    // 已闭合正文来自时间线（不是被裁掉的输出记录）
    expect(
      events.some(
        (event) => event.type === 'TEXT_MESSAGE_CONTENT' && event.delta === '时间线里的已闭合正文',
      ),
    ).toBe(true)
    // 未闭合 part 的增量仍然接得上
    expect(
      events.some(
        (event) => event.type === 'TEXT_MESSAGE_CONTENT' && event.delta === '还在流的部分',
      ),
    ).toBe(true)
    sink.stop()

    await runs.finish(run.id, { status: RunStatus.Interrupted })
    await streamStore.clearRun(run.id)
  }, 30_000)

  it('按用户续流（不知道 runId 时）：找到进行中的那一轮就补发，没有就返回 false → 204', async () => {
    // 场景：页面刷新后前端不知道 runId（它只在 data-run 块里给过一次）→ 服务端按登录用户找
    const conversation = await conversations.create(USER, {})
    createdConversationIds.push(conversation.id)

    // ① 没有进行中的运行 → false（控制器回 204，AI SDK 静默收尾）
    const empty = await collectFrames('client_none_1')
    const none = await chat.resumeCurrentRun(USER, 0, noopResponse(), undefined, 'client_none_1')
    expect(none).toBe(false)
    expect(empty.frames).toHaveLength(0)
    empty.stop()

    // ② 有进行中的运行 → 补发（含本轮身份 data-run，前端据此重新拿到 runId）
    const run = await runs.create({
      conversationId: conversation.id,
      agentKey: DEFAULT_AGENT_KEY,
      status: RunStatus.Running,
      triggeredBy: USER,
    })
    await streamStore.startRun(run.id, { status: RunStatus.Running, stage: 'generating' })
    await appendChunks(run.id, {
      type: 'data-run',
      data: { runId: run.id, conversationId: conversation.id, agentKey: DEFAULT_AGENT_KEY },
    })
    await appendChunks(run.id, { type: 'text-delta', id: 't1', delta: '接回来了' })
    await appendChunks(run.id, { type: STREAM_END_MARKER })

    const sink = await collectFrames('client_resume_2')
    const resumed = await chat.resumeCurrentRun(
      USER,
      0,
      noopResponse(),
      undefined,
      'client_resume_2',
    )
    expect(resumed).toBe(true)
    await waitFor(async () => sink.frames.some((frame) => frame.final))
    expect(sink.text()).toContain('接回来了')
    expect(sink.text()).toContain(run.id)
    sink.stop()

    await runs.finish(run.id, { status: RunStatus.Interrupted })
    await streamStore.clearRun(run.id)
  }, 30_000)

  /**
   * 串流回归（用户反馈）：会话 A 正在跑，切到已跑完的会话 B —— B 不能接上 A 的流。
   *
   * 旧实现只按「登录用户」跨会话找最近一条活动 run，任意会话页挂载都会接回别的会话；
   * 现在按 `conversationId` 收窄：B 没有活动 run → false（控制器回 204），A 仍能接回。
   */
  it('按会话隔离续流：A 在跑时打开 B 不串流，回到 A 仍能接回', async () => {
    const runningConversation = await conversations.create(USER, {})
    const idleConversation = await conversations.create(USER, {})
    createdConversationIds.push(runningConversation.id, idleConversation.id)

    const run = await runs.create({
      conversationId: runningConversation.id,
      agentKey: DEFAULT_AGENT_KEY,
      status: RunStatus.Running,
      triggeredBy: USER,
    })
    await streamStore.startRun(run.id, { status: RunStatus.Running, stage: 'generating' })
    await appendChunks(run.id, {
      type: 'data-run',
      data: {
        runId: run.id,
        conversationId: runningConversation.id,
        agentKey: DEFAULT_AGENT_KEY,
      },
    })
    await appendChunks(run.id, { type: 'text-delta', id: 't1', delta: 'A 的正文' })
    await appendChunks(run.id, { type: STREAM_END_MARKER })

    // 当前看的是 B：没有活动 run，一帧都不该发（AI SDK 收到 204 静默收尾）
    const idle = await collectFrames('client_idle_1')
    const none = await chat.resumeCurrentRun(
      USER,
      0,
      noopResponse(),
      idleConversation.id,
      'client_idle_1',
    )
    expect(none).toBe(false)
    expect(idle.frames).toHaveLength(0)
    idle.stop()

    // 回到 A：仍能接回自己那一轮
    const sink = await collectFrames('client_run_1')
    const resumed = await chat.resumeCurrentRun(
      USER,
      0,
      noopResponse(),
      runningConversation.id,
      'client_run_1',
    )
    expect(resumed).toBe(true)
    await waitFor(async () => sink.frames.some((frame) => frame.final))
    expect(sink.text()).toContain('A 的正文')
    sink.stop()

    await runs.finish(run.id, { status: RunStatus.Interrupted })
    await streamStore.clearRun(run.id)
  }, 30_000)

  /**
   * 崩溃重启后旧进程没来得及删 Redis 进度（TTL 6h），而 Postgres 里这一轮已经被
   * 启动清理标成 `interrupted`。重连必须以 **Postgres 终态**为准返回 false，
   * 否则客户端会"接回"一条永远没有新片段的死流。
   */
  it('已中断的运行：即使 Redis 进度还在，也不接回（Postgres 终态优先）', async () => {
    const conversation = await conversations.create(USER, {})
    createdConversationIds.push(conversation.id)
    const run = await runs.create({
      conversationId: conversation.id,
      agentKey: DEFAULT_AGENT_KEY,
      status: RunStatus.Interrupted,
    })
    // 模拟旧进程留下的进度键
    await streamStore.startRun(run.id, { status: RunStatus.Running, stage: 'generating' })

    const resumed = await chat.resumeRun(USER, run.id, 0, {
      writeHead: () => undefined,
      write: () => undefined,
      end: () => undefined,
      writableEnded: false,
      on: () => undefined,
    })
    expect(resumed).toBe(false)
    await streamStore.clearRun(run.id)
  })

  it('没有进行中的流 → 重连返回 false（控制器据此回 204）', async () => {
    const conversation = await conversations.create(USER, {})
    createdConversationIds.push(conversation.id)
    const run = await runs.create({
      conversationId: conversation.id,
      agentKey: DEFAULT_AGENT_KEY,
      status: RunStatus.Succeeded,
    })
    const resumed = await chat.resumeRun(USER, run.id, 0, {
      writeHead: () => undefined,
      write: () => undefined,
      end: () => undefined,
      writableEnded: false,
      on: () => undefined,
    })
    expect(resumed).toBe(false)
  })

  /**
   * 带附件的**流式**用例（2026-10-07 补）。
   *
   * 为什么必须单独有这一条：用户实际走的就是流式，而"带附件"的用例原先只覆盖了非流式 ——
   * 曾经有个 bug（Mastra 在 durable 下把多模态 content 压平成字符串、图片静默丢失）
   * 恰好只在"官方适配器 + 某条调用路径"上现形，非流式用例与 mock 路径都看不见它。
   * 这里断言的是**模型真的收到了图**，而不只是"接口返回 200"。
   */
  it('带附件：图片真的进了模型请求（流式路径同样不被压平）', async () => {
    const attachment = {
      key: 'user_ai_stream/shot.png',
      filename: 'shot.png',
      mediaType: 'image/png',
      bytes: STUB_IMAGE_BYTES.length,
    }
    const expectedDataUrl = `data:image/png;base64,${STUB_IMAGE_BYTES.toString('base64')}`

    mock.requests.length = 0
    const { status, text } = await postStream({
      message: '这张图里有什么？',
      attachments: [attachment],
    })
    expect(status).toBe(200)
    expect(text).not.toContain('[DONE]')
    expect(text).toContain('"RUN_FINISHED"')

    // 1) 模型请求里有这张图（data URL 形式的 image part）
    const withImage = mock.requests.filter((body) => JSON.stringify(body).includes(expectedDataUrl))
    expect(withImage.length).toBeGreaterThanOrEqual(1)

    // 2) 库里只落元数据：**不含 base64**（审计表不被内容撑变形）
    //
    // 会话 id 必须从本轮流里取，不能拿"会话列表首项"猜：列表按 `createdAt DESC` 排序，
    // 整份跑时前面的用例不断累积会话（并行用例也会新建），首项不一定是本次那条 → 查不到本轮的 user 时间线行
    // （顺序依赖，单跑能过、整份跑偶发挂）。`data-run` 块里的 id 是本轮唯一确定的句柄。
    const conversationId = conversationIdOfSse(text)!
    expect(conversationId).toBeTruthy()
    createdConversationIds.push(conversationId)
    const rows = await db.dataSource.query<{ payload: Record<string, unknown> }[]>(
      'SELECT payload FROM timelines WHERE conversation_id = $1 AND role = $2',
      [conversationId, TimelineRole.User],
    )
    expect(rows.length).toBeGreaterThanOrEqual(1)
    const dumped = JSON.stringify(rows.map((row) => row.payload))
    expect(dumped).not.toContain('base64')
    expect(dumped).toContain('shot.png')
  })

  it('工具挂起：问题卡事件落库，回答后用同一个 run 续跑', async () => {
    const { status, text } = await postStream({ message: `先问我几个问题 ${MOCK_ASK_MARKER}` })
    expect(status).toBe(200)
    expect(chunksOfSse(text).some((chunk) => chunk.type === 'data-tool-call-suspended')).toBe(true)
    expect(text).toContain('这份给谁看')

    const conversationId = conversationIdOfSse(text)!
    expect(conversationId).toBeTruthy()
    createdConversationIds.push(conversationId)

    // 挂起不是成功：会话仍被这一轮占着，状态是 suspended
    const suspended = await runs.findActive(conversationId)
    expect(suspended?.status).toBe(RunStatus.Suspended)
    expect(suspended?.id).toBeTruthy()
    const before = await timelines.list({ conversationId, page: 1, size: 200 })
    expect(before.items.some((item) => item.kind === TimelineKind.ToolSuspended)).toBe(true)
    const snap = await db.dataSource.query<{ snapshot: unknown; engine_run_id: string }[]>(
      'SELECT snapshot, engine_run_id FROM runs WHERE id = $1',
      [suspended!.id],
    )
    // 外层 loop 与内层 execution 两个快照都要在；只留一个会让 resume 丢 typedInput
    expect(Object.keys(snap[0]?.snapshot as object).sort()).toEqual([
      'durable-agentic-execution',
      'durable-agentic-loop',
    ])
    const suspendedRuns = (await mastra.getAgent('assistant').listSuspendedRuns()) as {
      total: number
    }
    expect(suspendedRuns.total).toBeGreaterThan(0)
    const memory = await agentMemory.recall({
      threadId: conversationId,
      resourceId: USER,
    })
    expect(memory.total).toBeGreaterThan(0)

    // 挂起期间同一会话不能再开一轮（部分唯一索引把 suspended 算作进行中）。
    // 这个测试 HTTP 壳没有全局 AppErrorFilter，所以只断言"被挡住"，不锁 409。
    const busy = await postStream({ conversationId, message: '挂起期间再开一轮' })
    expect(busy.status).not.toBe(200)
    serverErrors.length = 0

    const resumed = await postResume({
      runId: suspended!.id,
      toolCallId: 'call_mock_ask',
      answers: [
        { id: 'audience', value: '长辈自己' },
        { id: 'topics', value: ['接电话'] },
      ],
    })
    expect(resumed.status).toBe(200)
    expect(uiTextOfSse(resumed.text)).toContain(MOCK_FINAL_TEXT)
    expect(resumed.text).not.toContain('[DONE]')
    expect(resumed.text).toContain('"RUN_FINISHED"')

    // 同一条 run 走完：不再占会话，状态 succeeded
    expect(await runs.findActive(conversationId)).toBeNull()
    const rows = await db.dataSource.query<{ status: string }[]>(
      'SELECT status FROM runs WHERE id = $1',
      [suspended!.id],
    )
    expect(rows[0]?.status).toBe(RunStatus.Succeeded)

    // 工具结果行也要认得出是哪个工具（历史重建靠它把问题卡收起来）
    const after = await timelines.list({ conversationId, page: 1, size: 200 })

    expect(
      after.items.some(
        (item) => item.kind === TimelineKind.ToolResult && item.toolKey === MOCK_ASK_TOOL,
      ),
    ).toBe(true)

    // 问答记录要能**结构化**重建：时间线存的是 `{ answers }`（不是拼给模型看的文本），
    // 历史重建据此按题还原"问了什么 / 答了什么"，卡片留在原位置
    const answerRow = after.items.find(
      (item) => item.kind === TimelineKind.ToolResult && item.toolKey === MOCK_ASK_TOOL,
    )
    const answerOutput = (
      answerRow?.payload as { output?: { text?: unknown; answers?: unknown } } | undefined
    )?.output
    // 出参是结构化对象：`text` 给模型读、`answers` 给前端还原；模型那份由 toModelOutput 只取 text
    expect(answerOutput?.text).toContain('用户已回答')
    expect(answerOutput?.answers).toEqual([
      { id: 'audience', value: '长辈自己' },
      { id: 'topics', value: ['接电话'] },
    ])
  }, 30_000)

  it('工具挂起：取消整组回答也会续跑，并把 cancelled 落进时间线', async () => {
    const { status, text } = await postStream({ message: `先问再取消 ${MOCK_ASK_MARKER}` })
    expect(status).toBe(200)
    const conversationId = conversationIdOfSse(text)!
    expect(conversationId).toBeTruthy()
    createdConversationIds.push(conversationId)

    const suspended = await runs.findActive(conversationId)
    expect(suspended?.status).toBe(RunStatus.Suspended)
    expect(suspended?.id).toBeTruthy()

    // 取消不是 stop：带上 `{ cancelled: true }` 从同一条 run 续跑，模型继续干活
    const resumed = await postResume({
      runId: suspended!.id,
      toolCallId: 'call_mock_ask',
      cancelled: true,
    })
    expect(resumed.status).toBe(200)
    expect(uiTextOfSse(resumed.text)).toContain(MOCK_FINAL_TEXT)
    expect(resumed.text).not.toContain('[DONE]')

    expect(await runs.findActive(conversationId)).toBeNull()
    const rows = await db.dataSource.query<{ status: string }[]>(
      'SELECT status FROM runs WHERE id = $1',
      [suspended!.id],
    )
    expect(rows[0]?.status).toBe(RunStatus.Succeeded)

    const after = await timelines.list({ conversationId, page: 1, size: 200 })
    const cancelRow = after.items.find(
      (item) => item.kind === TimelineKind.ToolResult && item.toolKey === MOCK_ASK_TOOL,
    )
    const cancelOutput = (
      cancelRow?.payload as { output?: { cancelled?: unknown; answers?: unknown } } | undefined
    )?.output
    expect(cancelOutput?.cancelled).toBe(true)
    expect(cancelOutput?.answers).toEqual([])
  }, 30_000)

  /**
   * 上游 Issue 1（P0）：续跑后又挂起时，runtime 不能把这条 engine run 的 suspension fence 掉。
   *
   * 早先第一段续跑收尾时无条件 `agent.abortRunStream(run.engineRunId)`，Mastra 1.82 的
   * `abortRunStream → abortRun(runId, pubsub, { fenceResume = true })` 语义是"abort 发生在
   * 挂起期间 → 这个 suspension 永远不能恢复"，第二次回答于是抛
   * `cannot resume aborted run`、run 标 failed 3302。这里把整条链路走一遍：
   * 挂起 → 回答 → **再挂起** → 再回答 → 成功。
   */
  it('连续两次挂起：第二次回答同样能续跑（不被 resume fence 挡住）', async () => {
    const { status, text } = await postStream({ message: `分两次问我 ${MOCK_ASK_TWICE_MARKER}` })
    expect(status).toBe(200)
    expect(chunksOfSse(text).some((chunk) => chunk.type === 'data-tool-call-suspended')).toBe(true)

    const conversationId = conversationIdOfSse(text)!
    expect(conversationId).toBeTruthy()
    createdConversationIds.push(conversationId)

    const first = await runs.findActive(conversationId)
    expect(first?.status).toBe(RunStatus.Suspended)
    expect(first?.id).toBeTruthy()

    // 第一次回答：模型继续跑几步，然后**又挂起**（同一条 run，另一个 toolCallId）
    const second = await postResume({
      runId: first!.id,
      toolCallId: 'call_mock_ask_1',
      answers: [{ id: 'audience', value: '长辈自己' }],
    })
    expect(second.status).toBe(200)
    expect(
      chunksOfSse(second.text).some((chunk) => chunk.type === 'data-tool-call-suspended'),
    ).toBe(true)
    // 又挂起了不是失败：这条 run 仍停在 suspended，等第二次回答
    const stillSuspended = await runs.findActive(conversationId)
    expect(stillSuspended?.id).toBe(first!.id)
    expect(stillSuspended?.status).toBe(RunStatus.Suspended)
    const afterFirst = await db.dataSource.query<{ status: string }[]>(
      'SELECT status FROM runs WHERE id = $1',
      [first!.id],
    )
    expect(afterFirst[0]?.status).toBe(RunStatus.Suspended)

    // 第二次回答：这才是被 fence 挡住的那一步（修复前这里 500 / run 标 failed 3302）
    const third = await postResume({
      runId: first!.id,
      toolCallId: 'call_mock_ask_2',
      answers: [{ id: 'audience', value: '同事' }],
    })
    expect(third.status).toBe(200)
    expect(uiTextOfSse(third.text)).toContain(MOCK_FINAL_TEXT)
    expect(await runs.findActive(conversationId)).toBeNull()
    const rows = await db.dataSource.query<{ status: string }[]>(
      'SELECT status FROM runs WHERE id = $1',
      [first!.id],
    )
    expect(rows[0]?.status).toBe(RunStatus.Succeeded)

    // 两次回答各落一条问题工具的结果行（历史重建靠它把两张卡都收成只读）
    const after = await timelines.list({ conversationId, page: 1, size: 200 })
    const askResults = after.items.filter(
      (item) => item.kind === TimelineKind.ToolResult && item.toolKey === MOCK_ASK_TOOL,
    )
    expect(askResults).toHaveLength(2)
  }, 40_000)

  it('子 agent 并行：一步派 4 个，全部同时跑（并发闸门 5）', async () => {
    const { status, text } = await postStream({
      message: `并行跑四路子助手 ${MOCK_DELEGATE_PARALLEL_MARKER}`,
    })
    expect(status).toBe(200)
    const conversationId = conversationIdOfSse(text)!
    expect(conversationId).toBeTruthy()
    createdConversationIds.push(conversationId)

    const children = await db.dataSource.query<
      { id: string; status: string; started_at: string; finished_at: string }[]
    >(
      `SELECT id, status, started_at, finished_at FROM runs
        WHERE parent_run_id IN (
          SELECT id FROM runs WHERE conversation_id = $1 AND parent_run_id IS NULL
        )
        ORDER BY started_at`,
      [conversationId],
    )
    expect(children).toHaveLength(4)
    expect(children.every((row) => row.status === RunStatus.Succeeded)).toBe(true)

    // 并发峰值 = 运行区间的最大重叠数：闸门是 5，4 个应当全部重叠
    const points = children
      .flatMap((row) => [
        { at: new Date(row.started_at).getTime(), delta: 1 },
        { at: new Date(row.finished_at).getTime(), delta: -1 },
      ])
      .sort((left, right) => left.at - right.at || left.delta - right.delta)
    let active = 0
    let peak = 0
    for (const point of points) {
      active += point.delta
      peak = Math.max(peak, active)
    }
    expect(peak).toBe(4)
  }, 60_000)

  it('上游返回 502：这一轮落 failed（不是 succeeded），且只留一张错误卡', async () => {
    const { status, text } = await postStream({
      message: `模拟上游断连 ${MOCK_UPSTREAM_ERROR_MARKER}`,
    })
    expect(status).toBe(200)
    const conversationId = conversationIdOfSse(text)!
    expect(conversationId).toBeTruthy()
    createdConversationIds.push(conversationId)

    /**
     * AI SDK 会把上游 502 落成 `error` chunk（不抛异常）：收尾必须自己看 errorText，
     * 否则这一轮会被记成 succeeded（2026-12-01 实测）。
     */
    const [row] = await db.dataSource.query<
      { status: string; error_stage: string | null; error_message: string | null }[]
    >(
      `SELECT status, error_stage, error_message FROM runs
        WHERE conversation_id = $1 AND parent_run_id IS NULL
        ORDER BY created_at DESC LIMIT 1`,
      [conversationId],
    )
    expect(row?.status).toBe(RunStatus.Failed)
    expect(row?.error_stage).toBe('model')
    expect(row?.error_message).toContain(MOCK_UPSTREAM_ERROR_TEXT)

    // 录制器已经落过一张 stage=stream 的卡；失败收尾要跳过，避免两张错误卡
    const errors = await db.dataSource.query<{ payload: { stage?: string } }[]>(
      `SELECT payload FROM timelines WHERE conversation_id = $1 AND kind = 'error' ORDER BY seq`,
      [conversationId],
    )
    expect(errors).toHaveLength(1)
    expect(errors[0]?.payload.stage).toBe('stream')
  }, 30_000)

  it('挂起中的一轮可以主动停止，释放会话', async () => {
    const { status, text } = await postStream({ message: `问完就停 ${MOCK_ASK_MARKER}` })
    expect(status).toBe(200)
    expect(chunksOfSse(text).some((chunk) => chunk.type === 'data-tool-call-suspended')).toBe(true)

    const conversationId = conversationIdOfSse(text)!
    expect(conversationId).toBeTruthy()
    createdConversationIds.push(conversationId)
    const suspended = await runs.findActive(conversationId)
    expect(suspended?.status).toBe(RunStatus.Suspended)

    await chat.stopRun(USER, suspended!.id)
    expect(await runs.findActive(conversationId)).toBeNull()
    const rows = await db.dataSource.query<{ status: string }[]>(
      'SELECT status FROM runs WHERE id = $1',
      [suspended!.id],
    )
    expect(rows[0]?.status).toBe(RunStatus.Canceled)
  }, 30_000)

  /**
   * **建流前失败也必须落终态**（2026-10-18 修）。
   *
   * 早先"解析模型 / 读附件 / 组装上下文"写在 try 外面：一失败只留下一条 `running` 的行，
   * 前端看不到错误，下一次发送还会被部分唯一索引挡成 3306，直到看门狗 60s 后判超时。
   * 这里用"模型解析失败"复现，断言：
   * 1. 请求本身报错（不是空回答）；
   * 2. 会话**立刻**可以再发一轮（没有遗留的进行中运行）。
   */
  it('建流前失败：运行落终态，会话不会被锁死（可直接重试）', async () => {
    const conversation = await conversations.create(USER, {})
    createdConversationIds.push(conversation.id)

    failModelResolution = true
    try {
      const failed = await postStream({
        conversationId: conversation.id,
        message: '这一轮应该失败',
      })
      expect(failed.status).not.toBe(200)
    } finally {
      failModelResolution = false
    }

    // 没有遗留的进行中运行 —— 下一个 3306 就不会出现
    expect(await runs.findActive(conversation.id)).toBeNull()

    // 紧接着重试：同一个会话应当能直接开跑（不被 3306 挡）
    const retried = await postStream({ conversationId: conversation.id, message: '再试一次' })
    expect(retried.status).toBe(200)
    expect(retried.text).not.toContain('[DONE]')
    expect(retried.text).toContain('"RUN_FINISHED"')

    // 这个用例故意让处理器抛了一次错，清掉以免影响后面的断言（本文件把它们当"意外"）
    serverErrors.length = 0
  })

  it('入站 x-request-id 落到 run.request_id（排队路径也保留）', async () => {
    const conversation = await conversations.create(USER, {})
    createdConversationIds.push(conversation.id)

    const result = await chatTurn.chat(USER, {
      conversationId: conversation.id,
      message: '带 requestId 的一轮',
      requestId: 'req_test_1',
    } as never)
    const rows = await db.dataSource.query<{ request_id: string }[]>(
      'SELECT request_id FROM runs WHERE id = $1',
      [result.runId],
    )
    expect(rows[0]?.request_id).toBe('req_test_1')
  })
})
