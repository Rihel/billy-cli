import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationRunQueueDispatcher } from '../src/modules/ai/runtime/queue/run-queue.dispatcher.js'

const silentLogger = {
  info: () => undefined,
  log: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
} as never

/** 只覆盖 tick / reconcile 用到的队列入口；DataSource 就绪状态可控 */
const createHarness = (initialized: boolean) => {
  const queue = {
    recoverStale: vi.fn(async () => undefined),
    listUnfinished: vi.fn(async () => []),
    listQueuedConversationIds: vi.fn(async () => [] as string[]),
  }
  const db = { dataSource: { isInitialized: initialized } }
  const dispatcher = new ConversationRunQueueDispatcher(
    queue as never,
    {} as never,
    {} as never,
    db as never,
    silentLogger,
  )
  return { dispatcher, queue, db }
}

beforeEach(() => {
  delete process.env.DISABLE_RUN_QUEUE_DISPATCHER
})

afterEach(() => {
  vi.useRealTimers()
})

describe('ConversationRunQueueDispatcher 生命周期（防启动期误报）', () => {
  it('DataSource 未就绪时 tick 直接跳过，不碰队列', async () => {
    const { dispatcher, queue } = createHarness(false)

    expect(await dispatcher.tick()).toBe(0)
    expect(queue.recoverStale).not.toHaveBeenCalled()
    expect(queue.listUnfinished).not.toHaveBeenCalled()
    expect(queue.listQueuedConversationIds).not.toHaveBeenCalled()
  })

  it('轮询在 onApplicationBootstrap 启动；未就绪空转，就绪后开始扫队列，销毁后停止', async () => {
    vi.useFakeTimers()
    const { dispatcher, queue, db } = createHarness(false)

    dispatcher.onApplicationBootstrap()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(queue.listQueuedConversationIds).not.toHaveBeenCalled()

    db.dataSource.isInitialized = true
    await vi.advanceTimersByTimeAsync(1_000)
    expect(queue.listQueuedConversationIds).toHaveBeenCalledTimes(1)

    dispatcher.onModuleDestroy()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(queue.listQueuedConversationIds).toHaveBeenCalledTimes(1)
  })
})
