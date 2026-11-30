import { describe, expect, it } from 'vitest'
import type { ChatMessageState } from '../src/app/(app)/(standalone)/main/ai/chat/chat-session.ts'
import type { ChatTurn } from '../src/app/(app)/(standalone)/main/ai/chat/chat-turns.ts'
import {
  activeTurnIndexAt,
  clipTurnPreview,
  READING_LINE_MAX_INSET,
  readingLineAt,
  TURN_PROMPT_PREVIEW_LIMIT,
  TURN_RESPONSE_PREVIEW_LIMIT,
  turnPreviewOf,
} from '../src/app/(app)/(standalone)/main/ai/chat/turn-rail.ts'

/** 一条只带文本单元的消息（指示器预览只读正文，其余字段与它无关） */
const message = (id: string, role: 'user' | 'assistant', texts: string[]): ChatMessageState =>
  ({
    id,
    role,
    units: texts.map((text, index) => ({
      kind: 'text' as const,
      key: `${id}-${index}`,
      index,
      text,
      streaming: false,
    })),
  }) as ChatMessageState

const turn = (key: string, messages: ChatMessageState[]): ChatTurn => ({ key, messages })

describe('clipTurnPreview', () => {
  it('折叠空白并按上限截断，补省略号', () => {
    const text = 'a'.repeat(TURN_PROMPT_PREVIEW_LIMIT + 10)

    expect(clipTurnPreview([text], TURN_PROMPT_PREVIEW_LIMIT)).toBe(
      `${'a'.repeat(TURN_PROMPT_PREVIEW_LIMIT - 1)}…`,
    )
  })

  it('未超限时原样返回（多段之间补一个空格）', () => {
    expect(clipTurnPreview(['你好，', '世界\n\n  第二轮'], 50)).toBe('你好， 世界 第二轮')
  })

  it('空输入返回空串（还没回答 / 只有附件）', () => {
    expect(clipTurnPreview([], 50)).toBe('')
    expect(clipTurnPreview(['   '], 50)).toBe('')
  })
})

describe('turnPreviewOf', () => {
  it('问句取该轮用户消息，回答取最后一条有正文的助手消息', () => {
    const preview = turnPreviewOf(
      turn('u1', [
        message('u1', 'user', ['第一条问句']),
        message('a1', 'assistant', ['中间步骤']),
        message('a2', 'assistant', ['最终回答的开头']),
      ]),
    )

    expect(preview.prompt).toBe('第一条问句')
    expect(preview.response).toBe('最终回答的开头')
  })

  it('没有用户消息（历史从助手消息开始）时问句为空', () => {
    const preview = turnPreviewOf(turn('a0', [message('a0', 'assistant', ['前置回答'])]))

    expect(preview.prompt).toBe('')
    expect(preview.response).toBe('前置回答')
  })

  it('还没回答时回答为空串', () => {
    const preview = turnPreviewOf(turn('u1', [message('u1', 'user', ['刚发出去'])]))

    expect(preview.prompt).toBe('刚发出去')
    expect(preview.response).toBe('')
  })

  it('回答超过预算时按回答上限截断', () => {
    const preview = turnPreviewOf(
      turn('u1', [
        message('u1', 'user', ['问']),
        message('a1', 'assistant', ['b'.repeat(TURN_RESPONSE_PREVIEW_LIMIT + 20)]),
      ]),
    )

    expect(preview.response).toBe(`${'b'.repeat(TURN_RESPONSE_PREVIEW_LIMIT - 1)}…`)
  })
})

describe('readingLineAt / activeTurnIndexAt', () => {
  it('阅读线下探 min(96px, 20% 视口高)', () => {
    expect(readingLineAt(100, 400)).toBe(100 + 80)
    expect(readingLineAt(100, 1000)).toBe(100 + READING_LINE_MAX_INSET)
  })

  it('取阅读线上方最近的一轮', () => {
    const tops = [0, 200, 500, 900]

    expect(activeTurnIndexAt(tops, 600)).toBe(2)
    expect(activeTurnIndexAt(tops, 500)).toBe(2)
    expect(activeTurnIndexAt(tops, 100)).toBe(0)
  })

  it('没有任何一轮落在线上方时归第一轮', () => {
    expect(activeTurnIndexAt([120, 300], 0)).toBe(0)
    expect(activeTurnIndexAt([], 0)).toBe(0)
  })
})
