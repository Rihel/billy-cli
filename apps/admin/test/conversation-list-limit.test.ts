import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AgentConversationModel } from '@repo/shared'
import {
  ConversationGroupList,
  type ConversationGroup,
  type ConversationListState,
} from '../src/app/(app)/(standalone)/main/ai/chat/conversation-list.tsx'
import { conversationPath } from '../src/app/(app)/(standalone)/main/ai/chat/routes.ts'

/**
 * 会话列表的**组内收口**（2026-11-29）：每个工作区分组默认只露前 5 条，
 * 其余折在「展开其余 N 个会话」后面；当前会话被挡在外时整组强制展开。
 *
 * 钉住三件事：
 * 1. 5 条以内原样全出，不出现那个入口（否则短列表里多一行噪音）；
 * 2. 超过 5 条只出前 5 条，入口写清"还有几条"；
 * 3. 当前会话在第 6 条以后时**不能被藏**——整组展开，且不再给「收起」。
 */
const conversation = (id: string): AgentConversationModel =>
  ({
    id,
    title: `会话 ${id}`,
    updatedAt: '2026-11-29T10:00:00.000Z',
    createdAt: '2026-11-29T10:00:00.000Z',
    turnCount: 1,
    running: false,
  }) as AgentConversationModel

const groupOf = (key: string, count: number): ConversationGroup => ({
  key,
  workspaceId: key === '未分组' ? null : 'ws-1',
  name: key,
  ownerId: null,
  ownerName: null,
  conversations: Array.from({ length: count }, (_, index) => conversation(`${key}-${index + 1}`)),
})

const listState: ConversationListState = {
  count: 0,
  isLoading: false,
  hasNextPage: false,
  isFetchingNextPage: false,
  onLoadMore: () => {},
}

const render = (groups: ConversationGroup[], pathname = '/main/ai/chat/new'): string =>
  renderToStaticMarkup(
    createElement(ConversationGroupList, {
      variant: 'sidebar',
      groups,
      collapsed: new Set<string>(),
      onToggleGroup: () => {},
      pathname,
      me: 'u1',
      list: listState,
      onRename: () => {},
      onDelete: () => {},
      onCreateInWorkspace: () => {},
      onDeleteWorkspace: () => {},
      deleteWorkspacePending: false,
    }),
  )

describe('会话列表组内收口', () => {
  it('5 条以内全出，不出现「展开其余」', () => {
    const html = render([groupOf('g', 5)])
    expect(html).toContain('会话 g-5')
    expect(html).not.toContain('展开其余')
  })

  it('超过 5 条只出前 5 条，其余折在入口后面', () => {
    const html = render([groupOf('g', 7)])
    expect(html).toContain('会话 g-5')
    expect(html).not.toContain('会话 g-6')
    expect(html).toContain('展开其余 2 个会话')
  })

  it('当前会话在第 6 条以后：整组展开，不再给收起', () => {
    const html = render([groupOf('g', 7)], conversationPath('g-7'))
    expect(html).toContain('会话 g-6')
    expect(html).toContain('会话 g-7')
    expect(html).not.toContain('展开其余')
    expect(html).not.toContain('>收起<')
  })

  it('多个分组各自按 5 条收口', () => {
    const html = render([groupOf('a', 6), groupOf('b', 4)])
    expect(html).toContain('会话 a-5')
    expect(html).not.toContain('会话 a-6')
    expect(html).toContain('会话 b-4')
    // 只有 a 组需要入口
    expect(html.match(/展开其余/g)?.length).toBe(1)
  })
})
