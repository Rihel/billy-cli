import type { ChatTurn } from './chat-turns'
import type { ChatMessageState } from './chat-session'

/**
 * 右侧轮次指示器（`turn-navigator.tsx`）的纯函数部分：预览摘要、阅读线、当前轮。
 *
 * 口径移植自 DSH web 的 `TurnNavigator`（`packages/client/ui-chat/src/client/chat/`）：
 * 预览卡只有问句 1 行 + 回答 3 行，摘要必须按字符预算算好；当前轮取**阅读线之上最近的一轮**，
 * 不是「视口里面积最大的那一轮」—— 读长回答时视口里一条用户消息都没有，后者会来回跳。
 */

/** 问句预览预算：约一行（13px 字号下 50 字） */
export const TURN_PROMPT_PREVIEW_LIMIT = 50
/** 回答预览预算：约三行（12px 字号下 120 字） */
export const TURN_RESPONSE_PREVIEW_LIMIT = 120
/** 阅读线下探的上限：视口顶再往下 96px（短视口按 20% 收） */
export const READING_LINE_MAX_INSET = 96

export interface TurnPreview {
  /** 用户问句（空轮次 / 只有附件时为空串） */
  prompt: string
  /** 助手回答开头（还没回答时为空串） */
  response: string
}

/** 一条消息里可见的正文片段（用户消息与助手回答都用这一份） */
const textPartsOf = (message: ChatMessageState): string[] =>
  message.units.flatMap((unit) => (unit.kind === 'text' ? [unit.text] : []))

const hasVisibleText = (message: ChatMessageState): boolean =>
  textPartsOf(message).some((text) => text.trim() !== '')

/**
 * 拼一段预览：折叠空白、截到 `limit` 字并补省略号。
 *
 * 逐段处理而不是先 join：正文可能有上万字（用户粘整份日志），
 * 预览只占几十字，不该为了它把整段拼一次再做正则替换。
 */
export const clipTurnPreview = (parts: Iterable<string>, limit: number): string => {
  let text = ''
  let clipped = false
  for (const part of parts) {
    if (text.length >= limit * 2) {
      clipped = true
      break
    }
    const chunk = part.length > limit * 2 ? part.slice(0, limit * 2) : part
    text += text === '' ? chunk : ` ${chunk}`
    if (chunk.length < part.length) {
      clipped = true
      break
    }
  }
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length > limit - 1) return `${normalized.slice(0, limit - 1).trimEnd()}…`
  return clipped ? `${normalized}…` : normalized
}

/**
 * 一轮 → 指示器预览。
 *
 * 回答取**这一轮最后一条有正文的助手消息**：一条消息内可能经过多次续跑，
 * 最后一版才是「这一轮最终说了什么」；还没回答（或只有工具调用）时为空串。
 */
export const turnPreviewOf = (turn: ChatTurn): TurnPreview => {
  const user = turn.messages.find((message) => message.role === 'user')
  const answered = [...turn.messages]
    .reverse()
    .find((message) => message.role === 'assistant' && hasVisibleText(message))
  return {
    prompt: user === undefined ? '' : clipTurnPreview(textPartsOf(user), TURN_PROMPT_PREVIEW_LIMIT),
    response:
      answered === undefined
        ? ''
        : clipTurnPreview(textPartsOf(answered), TURN_RESPONSE_PREVIEW_LIMIT),
  }
}

/**
 * 阅读线：滚动区顶再往下 `min(96px, 20% 视口高)`。
 *
 * 不用「滚动区顶」本身：一条用户气泡经常比 96px 还高，贴顶时它自己已经越过线，
 * 当前轮就会提前跳成下一轮；下探一小段才落在「人正在读的那一块」。
 */
export const readingLineAt = (viewportTop: number, viewportHeight: number): number =>
  viewportTop + Math.min(READING_LINE_MAX_INSET, viewportHeight * 0.2)

/**
 * 阅读线之上**最近**的一轮：`tops` 按 DOM 顺序（自上而下）排列，返回其下标。
 *
 * 没有落在线上方的一轮（读到大段回答开头）就归第一轮，保证指示器永远有高亮。
 */
export const activeTurnIndexAt = (tops: readonly number[], readingLine: number): number => {
  let active = 0
  for (let index = 0; index < tops.length; index += 1) {
    const top = tops[index]
    if (top === undefined || top > readingLine) break
    active = index
  }
  return active
}
