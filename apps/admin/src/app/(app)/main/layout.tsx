import { Suspense } from 'react'
import type { ReactNode } from 'react'
import { SidebarInset, SidebarProvider } from '@repo/ui'
import { AdminAuthBoundary } from '../../../components/AdminAuthBoundary'
import { AppHeader } from '../../../components/AppHeader'
import { AppSider } from '../../../components/AppSider'

export const dynamic = 'force-dynamic'

export type MainLayoutProps = Partial<{
  children: ReactNode
}>

/**
 * **管理台外壳**：左侧栏 + 分区页头 + 内容区。
 *
 * 2026-12-03 晚去掉全局顶栏（用户口径：「管理台的 ui 也可以改动了，比如去掉 header」）：
 * 原来「顶栏 + 侧栏」是两层壳，顶栏那 48px 只放品牌 / 切换 / 账号，把内容整体往下压一行。
 * 现在这些全收进侧栏（见 `AppSider`）：顶部品牌 + 「AI 会话」入口、中部模块菜单、底部账号 + 主题。
 * 侧栏因此直接顶到窗口上沿，`Sidebar` 的 `fixed` 容器不再需要按顶栏高度下移。
 *
 * 鉴权与身份注入抽在 `AdminAuthBoundary` 里（`app/(standalone)/main/layout.tsx` 也用同一份）——
 * 两棵布局树各有各的外壳，但**守卫只有一份实现**。
 *
 * 例外：`/main/ai/chat/**` 不走这里（它是独立布局，见 `app/(standalone)/main/layout.tsx`）——
 * 会话页是"全窗口工作台"，不需要左侧菜单与分区页头；回管理台的入口在它自己的左栏里。
 */
const MainLayout = async ({ children }: MainLayoutProps) => (
  <AdminAuthBoundary>
    <div className="flex h-dvh w-screen overflow-hidden bg-background">
      <SidebarProvider className="min-h-0 min-w-0 flex-1">
        <AppSider />
        {/* 内容区：嵌入式（与侧栏同底连续，无漂浮面板） */}
        <SidebarInset className="overflow-hidden">
          <AppHeader className="shrink-0" />
          <main className="min-w-0 flex-1 overflow-hidden">
            <Suspense>{children}</Suspense>
          </main>
        </SidebarInset>
      </SidebarProvider>
    </div>
  </AdminAuthBoundary>
)

export default MainLayout
