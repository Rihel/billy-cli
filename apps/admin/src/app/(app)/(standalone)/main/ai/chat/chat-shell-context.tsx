'use client'

import { createContext, useContext } from 'react'

/**
 * 会话页外壳给页面内容的那几个入口。
 *
 * 放在单独模块里，避免页头组件反过来 import layout 造成循环。
 *
 * 两件事都在这一份里：手机端的「打开会话列表」抽屉、桌面端「会话栏收起后标题左边那几个图标」。
 * 它们都是"页头要能驱动外壳"的同一类需求，拆成两个 context 只会让 Provider 套两层。
 */
export interface ChatShell {
  /** 手机端：打开「会话列表」抽屉 */
  openConversations: () => void
  /** 桌面端：会话栏是不是收起了（决定标题左边要不要出图标） */
  sidebarCollapsed: boolean
  /** 桌面端：把会话栏展开回上次的宽度 */
  expandSidebar: () => void
}

export const ChatShellContext = createContext<ChatShell | null>(null)

export const useChatShell = (): ChatShell | null => useContext(ChatShellContext)
