import type { ReactNode } from 'react'
import { AdminAuthBoundary } from '../../../../components/AdminAuthBoundary'

/**
 * **全窗口画布布局**（技能编辑器用）。
 *
 * 与 `(standalone)`（AI 会话页）的区别：这里不套 `chat-type-scale` —— 会话页以 14px 为基准
 * （2026-12-03 从 12px 抬回，见 app/globals.css），技能编辑器直接用全站字号档位。
 * 两棵树都复用同一份 `AdminAuthBoundary`。
 *
 * **不再挂 `AppTopBar`**（2026-12-03 用户口径「技能详情页的 header 也能去掉」）：
 * 编辑器自己那条工具条已经承担了页头 —— 返回技能库、技能标识、启用开关、设置、保存；
 * 顶栏原本还提供「会话 / 管理」切换、主题与账号，这几样**下沉到编辑器工具条右侧**，
 * 所以去掉顶栏不会把人困在画布里（这是当初挂顶栏的唯一理由）。
 * 腾出来的 3rem 全部还给正文：写脚本时纵向空间更值钱。
 *
 * 路由组不产生 URL 段：地址仍是 `/main/ai/skills/[skillKey]`，菜单 / 书签 / proxy 都不用动。
 */
export const dynamic = 'force-dynamic'

export default function CanvasLayout({ children }: { children: ReactNode }) {
  return (
    <AdminAuthBoundary>
      <div className="flex h-dvh w-screen flex-col overflow-clip bg-background">
        <div className="min-h-0 flex-1 overflow-clip">{children}</div>
      </div>
    </AdminAuthBoundary>
  )
}
