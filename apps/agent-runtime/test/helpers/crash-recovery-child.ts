/**
 * 进程级崩溃恢复验证的子进程（由 `ai-process-crash-recovery.test.ts` 拉起）。
 *
 * - `CRASH_MODE=owner`：模拟「跑到一半的进程」——建会话 + running run，然后挂住等被 SIGKILL；
 * - `CRASH_MODE=boot`：模拟「重启后的进程」——只跑 `AgentRecoveryService` 的启动清理。
 *
 * 必须用 `NODE_ENV=development` 启动：恢复服务的启动清理在 `NODE_ENV=test` 下会主动跳过
 * （避免测试进程把开发库里正在跑的会话标成中断）。
 */
import 'dotenv/config'
import { Db } from '@repo/kits'
import { RunStatus } from '@repo/shared'
import { ConversationEntity, RunEntity, TimelineEntity } from '@repo/db'
import type { AgentConfig as AgentConfigValue } from '../../src/modules/ai/foundation/config.js'
import { AgentRecoveryService } from '../../src/modules/ai/runtime/run/recovery.service.js'
import { ConversationRepository } from '../../src/modules/ai/runtime/conversation/conversation.repository.js'
import { RunRepository } from '../../src/modules/ai/runtime/run/run.repository.js'
import { TimelineRepository } from '../../src/modules/ai/runtime/run/timeline.repository.js'
import { DEFAULT_AGENT_KEY } from '../../src/modules/ai/domain/agents/index.js'

const silentLogger = {
  info: () => undefined,
  log: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
} as never

const config = {
  model: 'mock/mock-model',
  apiKey: 'k',
  contextTriggerRatio: 0.7,
  contextTrimTargetRatio: 0.5,
  contextKeepRecentTurns: 3,
  contextToolResultMaxRatio: 0.1,
  contextFallbackWindow: 32_000,
  contextModelWindows: {},
  durableEnabled: true,
  heartbeatTimeoutMs: 1_000,
  runTimeoutMs: 60_000,
  watchdogIntervalMs: 30_000,
  multiInstance: false,
} satisfies AgentConfigValue

const mode = process.env.CRASH_MODE
if (mode !== 'owner' && mode !== 'boot') {
  console.error('CRASH_MODE 必须是 owner 或 boot')
  process.exit(2)
}
if (process.env.NODE_ENV === 'test') {
  console.error('子进程不能用 NODE_ENV=test：恢复服务的启动清理会跳过')
  process.exit(2)
}

// 一次性测试库由父进程创建；owner 负责建表（CRASH_SYNC=1），boot 只连现成的表
const db = new Db(
  {
    url: process.env.DB_URL!,
    sync: process.env.CRASH_SYNC === '1',
    entities: [ConversationEntity, RunEntity, TimelineEntity],
  } as never,
  silentLogger,
)
await db.onApplicationBootstrap()

const runs = new RunRepository(db, { changed: async () => undefined })
const timelines = new TimelineRepository(db)

try {
  if (mode === 'owner') {
    const conversations = new ConversationRepository(db)
    const conversation = await conversations.create({
      userId: 'user_crash_e2e',
      agentKey: DEFAULT_AGENT_KEY,
      lastActiveAt: new Date(),
    })
    const run = await runs.create({
      conversationId: conversation.id,
      agentKey: DEFAULT_AGENT_KEY,
      status: RunStatus.Running,
      engineRunId: `engine_${Date.now().toString(36)}`,
    })
    process.stdout.write(`READY ${conversation.id} ${run.id}\n`)
  } else {
    const recovery = new AgentRecoveryService(
      null,
      config,
      runs,
      timelines,
      {} as never,
      silentLogger,
    )
    await recovery.onApplicationBootstrap()
    process.stdout.write('READY\n')
  }
} catch (error) {
  console.error(error)
  process.exit(1)
}

// 挂住等父进程 SIGKILL；不 unref，进程要一直活着
setInterval(() => undefined, 1 << 30)
