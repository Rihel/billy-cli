import type { AppLogger } from '@repo/kits'
import type { RunRepository } from './run.repository.js'
import type { ConversationRunQueue } from '../queue/run-queue.service.js'
import { cancelRemoteRunTasks } from '../common/remote-tool.client.js'

/** 级联取消的依赖 */
export interface CascadeStopDeps {
  runs: RunRepository
  runQueue?: ConversationRunQueue | null
  logger: AppLogger
}

/**
 * 父 run 结束（stop / 失败）→ 级联取消：
 * - 它派出的子 run（子会话里还在跑的）；
 * - 该会话所有 `subagent` 队列项（待唤醒的不再唤醒；用户消息不动）。
 *
 * 幂等：重复调用只是再查一遍。
 */
export const cascadeStop = async (
  deps: CascadeStopDeps,
  runId: string,
  conversationId: string,
): Promise<void> => {
  // 网关侧本轮的 session 任务一并取消（helper 内部吞错：网关抖不能拦住本地停止）
  await cancelRemoteRunTasks(runId, deps.logger)
  try {
    const children = await deps.runs.listChildren(runId)
    for (const child of children) {
      await deps.runs.cancelActive(child.conversationId)
      await deps.runQueue?.cancelByDedupe(child.id)
    }
    await deps.runQueue?.cancelConversation(conversationId, 'subagent')
  } catch (error) {
    deps.logger.warn('ai.run.cascade_cancel_failed', {
      runId,
      conversationId,
      reason: error instanceof Error ? error.message : String(error),
    })
  }
}
