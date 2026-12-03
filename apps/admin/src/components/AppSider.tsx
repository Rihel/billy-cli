'use client'

import Link from 'next/link'
import { MessagesSquareIcon } from 'lucide-react'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarSeparator,
  useSidebar,
} from '@repo/ui'
import { Pages } from '@/lib/constants'
import { AccountMenu, AppBrand } from './AppNav'
import { AppMenu } from './AppMenu'
import { ThemeToggle } from './ThemeToggle'

export type AppSiderProps = Partial<{}>

/**
 * **管理台侧栏**：品牌 + 「AI 会话」入口 + 模块菜单 + 账号。
 *
 * ## 2026-12-03 晚：去掉全局顶栏，导航全部收进这一栏
 *
 * 原先管理台上方还横着一条 `AppTopBar`（品牌 / 会话↔管理切换 / 主题 / 账号），
 * 与侧栏叠成两层壳、白占 48px 竖直空间。现在顶栏撤掉，侧栏顶到窗口上沿：
 * - 顶部：品牌（**点它不跳转**）+「AI 会话」一条菜单项 ——「会话」是另一个顶层分区，
 *   用菜单项表达比用两等分轨道更省地方，也和下面的配置页同一套交互；
 * - 中部：`AppMenu` 的四组配置页（保持原样）；
 * - 底部：账号 + 主题（原来在顶栏右上角）。
 *
 * 收起态（`collapsible="icon"`）由 `Sidebar` 自己处理：文字隐藏、只留图标，
 * 账号菜单跟着切成 `compact`（只剩头像），否则 48px 宽的导轨里塞不下名字。
 * **图标态下底部要竖排**：账号（32px）+ 主题（28px）并排就有 60px+，比 48px 的导轨还宽，
 * 会盖到右侧内容上（2026-12-03 反馈的「收起侧边栏有错位」就是它）。
 *
 * **2026-12-03 晚：从「悬浮胶囊」改成贴边整条**（用户口径：「侧边栏不要悬浮胶囊了，宽度大一点」）。
 * 原先 `variant="floating"` 是白面圆角卡、四周留 12px；现在 `variant="sidebar"`：
 * 侧栏贴到窗口左缘、上下通高，底色回到导轨色（`surface-3`），右侧一条 1px 发丝线与内容分开；
 * 宽度 14rem → **16rem**（256px，中文菜单 + 两行标题更从容）。
 *
 * 技能画布（`app/(app)/(canvas)`）既没有侧栏也没有顶栏（2026-12-03）—— 那一棵树是整窗编辑器，
 * 自己就是这么一块画布，不在这套壳里。
 */
export const AppSider = (_props: AppSiderProps) => {
  const { state } = useSidebar()
  const collapsed = state === 'collapsed'

  return (
    <Sidebar
      collapsible="icon"
      variant="sidebar"
      className="overflow-hidden border-r border-border"
    >
      <SidebarHeader className="gap-1 px-1 py-2">
        <AppBrand className="px-2 py-1 group-data-[collapsible=icon]:px-0" />
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              tooltip="AI 会话"
              render={
                <Link href={Pages.chat}>
                  <MessagesSquareIcon />
                  <span>AI 会话</span>
                </Link>
              }
            />
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarSeparator className="mx-2" />

      <SidebarContent>
        <AppMenu />
      </SidebarContent>

      <SidebarFooter className="flex-row items-center gap-1 px-2 py-2 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:gap-1 group-data-[collapsible=icon]:px-0">
        <AccountMenu compact={collapsed} className={collapsed ? undefined : 'min-w-0 flex-1'} />
        <ThemeToggle />
      </SidebarFooter>
    </Sidebar>
  )
}
