import type { ChatMessageState } from './chat-session'

/** 一轮：一条用户消息 + 它后面、下一条用户消息之前的全部消息（回答 / 工具 / 子助手都在里面） */
export interface ChatTurn {
  /** 轮次键：用该轮用户消息的 id（没有用户消息时用首条消息的 id） */
  key: string
  messages: ChatMessageState[]
}

/**
 * 按「用户消息」切轮次：一轮 = 一条用户消息 + 它的回答。
 *
 * 轮次是右侧指示器（`turn-navigator.tsx`）的锚点：一个轮次容器一根 mark，
 * 点击 mark 把正文滚到这一轮；预览摘要也按「该轮的问 + 答」生成。
 *
 * 2026-11-30 起用户气泡**不再吸顶**，分组本身仍然必要 —— 指示器需要「这一轮从哪里开始、
 * 到哪里结束」的边界，而且续跑 / 子助手唤醒可能在一条用户消息后追加多条助手消息。
 *
 * 历史异常兜底：第一条消息不是用户消息时，这批前置消息自成一组（仍然是一个 mark）。
 */
export const groupChatTurns = (messages: readonly ChatMessageState[]): ChatTurn[] => {
  const turns: ChatTurn[] = []
  for (const message of messages) {
    const current = turns[turns.length - 1]
    if (message.role === 'user' || !current) {
      turns.push({ key: message.id, messages: [message] })
      continue
    }
    current.messages.push(message)
  }
  return turns
}
