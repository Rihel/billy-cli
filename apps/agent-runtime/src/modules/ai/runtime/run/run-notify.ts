import type { AppLogger } from '@repo/kits'
import type { RunStatusStream } from './run-status.stream.js'

/** 新 run 通知的依赖 */
export interface RunNotifyDeps {
  runEvents?: RunStatusStream | null
  logger: AppLogger
}

/**
 * 新 run 启动 → 推 `conversation.run.started`。
 *
 * 排队 / 唤醒没有前端连接，靠这条事件自动续流；失败只 warn，不影响运行主流程。
 */
export const notifyRunStarted = async (
  deps: RunNotifyDeps,
  conversationId: string,
  runId: string,
  origin: 'user' | 'subagent',
): Promise<void> => {
  if (!deps.runEvents) return
  try {
    await deps.runEvents.started(conversationId, runId, origin)
  } catch (error) {
    deps.logger.warn('ai.run_status.started_failed', {
      conversationId,
      runId,
      reason: error instanceof Error ? error.message : String(error),
    })
  }
}
