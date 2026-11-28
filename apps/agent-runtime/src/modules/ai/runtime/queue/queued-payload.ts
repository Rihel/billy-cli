import dedent from 'dedent'
import type { ChatAttachmentModel } from '@repo/shared'

/** 队列 payload 的最小结构（jsonb 里存的是 unknown，读回来必须自己收口） */
export interface QueuedUserPayload {
  message: string
  modelId?: string
  attachments?: ChatAttachmentModel[]
  isAdmin: boolean
  /** 入站请求 id（排队后仍能把它串回同一条审计链路） */
  requestId?: string
}

/**
 * 同一批子助手的进度（`agent-runner` 入队时算好）。
 *
 * 为什么由引擎算：父 agent 每收到一个完成通知都要判断「还有没有在跑」，
 * 自己数就得来回查库 / 调工具；把名字直接写进通知，它只需要决定「继续做别的」还是「可以汇总了」。
 */
export interface SubAgentWakeProgress {
  /** 本批子助手总数（按 run 计） */
  total: number
  /** 已进入终态的数量（含刚完成的这个） */
  completed: number
  /** 仍在跑的子助手名字；为空数组 = 这一批全完了 */
  pending: string[]
}

/** 子 agent 完成唤醒的 payload（口径见 `docs/design/async-subagent.md` §3.1 / §6.1） */
export interface SubAgentWakePayload {
  subAgentId: string
  subRunId: string
  name: string
  status: string
  result: string | null
  error: string | null
  /** 结论落在工作区的文件（`subagents/...md`）；有它时通知只给路径与大小，不贴全文 */
  resultPath: string | null
  resultBytes: number | null
  resultLines: number | null
  /** 同批进度（同一父 run 下还有谁在跑） */
  progress?: SubAgentWakeProgress
}

export const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

export const asText = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

/** 用户排队消息 payload → 结构；缺 message 返回 null（调用方按"无法调度"失败） */
export const toQueuedUser = (payload: Record<string, unknown>): QueuedUserPayload | null => {
  const message = asText(payload.message)
  if (message === null) return null
  const attachments = Array.isArray(payload.attachments)
    ? (payload.attachments as ChatAttachmentModel[])
    : undefined
  const requestId = asText(payload.requestId)
  return {
    message,
    isAdmin: payload.isAdmin === true,
    ...(asText(payload.modelId) ? { modelId: asText(payload.modelId) as string } : {}),
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    ...(requestId ? { requestId } : {}),
  }
}

/** 子 agent 完成 payload → 结构；缺身份三件套返回 null */
export const toSubAgentWake = (payload: Record<string, unknown>): SubAgentWakePayload | null => {
  const subAgentId = asText(payload.subAgentId)
  const subRunId = asText(payload.subRunId)
  const name = asText(payload.name)
  if (!subAgentId || !subRunId || !name) return null
  const progress = toSubAgentWakeProgress(payload.progress)
  return {
    subAgentId,
    subRunId,
    name,
    status: asText(payload.status) ?? 'succeeded',
    result: asText(payload.result),
    error: asText(payload.error),
    resultPath: asText(payload.resultPath),
    resultBytes: typeof payload.resultBytes === 'number' ? payload.resultBytes : null,
    resultLines: typeof payload.resultLines === 'number' ? payload.resultLines : null,
    ...(progress ? { progress } : {}),
  }
}

/** 进度 → 结构（字段不认识就丢，不让一条脏 payload 炸掉整轮唤醒） */
export const toSubAgentWakeProgress = (value: unknown): SubAgentWakeProgress | null => {
  const record = asRecord(value)
  if (!record) return null
  const total = typeof record.total === 'number' ? record.total : 0
  if (total <= 0) return null
  return {
    total,
    completed: typeof record.completed === 'number' ? record.completed : 0,
    pending: Array.isArray(record.pending)
      ? record.pending.filter((item): item is string => typeof item === 'string')
      : [],
  }
}

/**
 * 给父模型的**内部系统通知**（内容不是用户说的，但**角色走 user**）。
 *
 * 为什么角色是 user：模型只把「最后一条 user」当成这一轮要回应的任务；走 system 时它会
 * 回退到最近的 user 消息（会话开头那条原问题），误判成「用户重复提问」并重复作答
 * （2026-11-15 实测：一次会话被误判 4 次，多烧约 220 万 token）。
 * 「不是用户说的」这层语义由**首尾两处加粗文案**承担，不靠角色区分。
 * 时间线仍不写用户消息 —— 只写一张系统卡。
 */
/** 字节数 → 人话（通知里只给"有多大"，不给正文） */
export const formatBytes = (bytes: number | null): string => {
  if (bytes === null) return '大小未知'
  return bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`
}

export const wakeNoticeText = (wake: SubAgentWakePayload): string => {
  const succeeded = wake.status === 'succeeded'
  const head = succeeded
    ? `子 agent「${wake.name}」已完成（subRunId=${wake.subRunId}）。`
    : `子 agent「${wake.name}」执行失败（状态：${wake.status}，subRunId=${wake.subRunId}）。`
  const body = succeeded
    ? wake.resultPath
      ? `它的结论已写入工作区：${wake.resultPath}（${formatBytes(wake.resultBytes)}${
          wake.resultLines !== null ? ` / ${wake.resultLines} 行` : ''
        }）。需要内容用 read-file 读这个路径（按行分页、可续读）。`
      : wake.result && wake.result.trim()
        ? '它没有把结论写成文件；完整内容请查看它的子会话。'
        : '它没有返回文本结论。'
    : wake.error
      ? `失败原因：${wake.error}`
      : '没有拿到失败原因。'
  const progress = wake.progress
    ? wake.progress.pending.length > 0
      ? `本批共 ${wake.progress.total} 个子助手：已完成 ${wake.progress.completed} 个，还有 ${wake.progress.pending.length} 个在跑（${wake.progress.pending.join('、')}）。先做别的，等它们完成；全部到齐后再做最终汇总。`
      : `本批共 ${wake.progress.total} 个子助手已全部结束，现在可以做最终汇总。`
    : ''
  return dedent`
    **［subagent-completion · 内部系统通知，不是用户的新消息］** ${head}
    ${body}

    ${progress}
    用户**没有**再发新消息：不要把这当成「用户重复提问」，也不要重答已经答过的内容。
    请基于上面的结论继续推进 —— 把子助手的结论合进已交付的答案 / 文件，需要细节可查看子会话；
    失败时判断是重试、换方案，还是向用户说明并给出下一步。
  `
}

/** 系统卡 payload：写时间线 + 作为 `data-subagent-completed` 实时块（前端同一形状） */
export const wakeCard = (wake: SubAgentWakePayload): Record<string, unknown> => ({
  status: 'subagent_completed',
  subAgentId: wake.subAgentId,
  subRunId: wake.subRunId,
  name: wake.name,
  childStatus: wake.status,
  // 取**尾部**：`result` 是子 agent 全部文本的拼接，开头是「我会先…」的过程叙述，
  // 结论在最后。取头部只会让卡片显示开场白（2026-11-15 实测卡片里看不到结论）。
  summary: wake.result ? wake.result.slice(-500) : null,
  error: wake.error,
  childConversationId: wake.subAgentId,
  // 同批进度（前端可忽略；有它就是「还有谁在跑」）
  ...(wake.progress ? { progress: wake.progress } : {}),
})
