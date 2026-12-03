import { Suspense } from 'react'
import type { ReactNode } from 'react'
import { AdminAuthBoundary } from '../../../../components/AdminAuthBoundary'

/**
 * **AI 会话页的独立布局**（只覆盖 `/main/ai/chat/**`）。
 *
 * 结构：放在路由组 `(standalone)` 下 —— 路由组**不产生 URL 段**，所以地址还是
 * `/main/ai/chat/...`（菜单、书签、proxy 匹配全不用动），但这一棵树**不再被管理台外壳包住**
 * （没有左侧菜单、没有分区页头）。
 *
 * 为什么独立：会话页是"全窗口工作台"。管理台外壳给的是左侧菜单 + 页头，
 * 而会话页**自己已经有**页头（标题 / 模型选择 / 右栏开关）与会话列表栏 ——
 * 两层壳叠在一起，等于把最宝贵的竖直空间白送掉，也让"聊天"看着还像后台表单。
 *
 * ## 2026-12-03：顶层导航从顶栏下沉到会话左栏
 *
 * 原先这里挂着共享顶栏 `AppTopBar`（`h-12`）：它确实解决了"独立布局变成孤岛"的问题，
 * 但也让会话页多出一整条只放品牌 / 切换 / 账号的横栏 —— 用户对比 DSH 桌面端后指出
 * 这条横栏是"看着不舒服"的一部分（同一屏里它既不承载内容，又把内容整体下压 48px）。
 *
 * 现在：品牌、会话 / 管理切换、主题、账号全部收进**会话左栏**（`chat/layout.tsx`：
 * 顶部品牌 + 切换、底部主题 + 账号），会话页因此是"一条竖栏 + 一张纸"，
 * 内容区不再被顶栏压一行。**入口仍然常驻**：左栏收起时留 56px 图标栏，
 * 手机上在「会话列表」抽屉里给同样的入口 —— 独立布局不会变成孤岛，这条约束没变。
 *
 * 技能画布（`(canvas)`）后来也去掉了顶栏；管理台更早就没有它 —— 现在**没有任何布局树挂 `AppTopBar`**，
 * 该组件已于 2026-12-04 删除，导航只在侧栏 / 会话左栏 / 技能编辑器工具条三处。
 *
 * 鉴权不能漏：这里复用与管理台**同一份** `AdminAuthBoundary`（守卫只有一份实现），
 * 并且照旧导出 `dynamic = 'force-dynamic'`（它读 cookies）。
 */
export const dynamic = 'force-dynamic'

export default function StandaloneAiLayout({ children }: { children: ReactNode }) {
  return (
    <AdminAuthBoundary>
      <div className="flex h-dvh w-screen flex-col overflow-clip bg-background">
        {/* `chat-type-scale`：会话页整棵子树的字号基准是 14px（见 app/globals.css 的说明）。
        现在整棵树都在这个基准下（顶栏已取消，没有"全局导航用另一套字号"的例外了）。 */}
        {/*
          内容容器用 `overflow-clip` 而不是 `overflow-hidden`：
          hidden 会留下一个**可被程序滚动**的滚动容器（focus / scrollIntoView 能改 scrollTop，
          表现是"整页被顶上去一截"）；clip 根本不建立滚动容器，从结构上杜绝这种位移。
        */}
        <div className="chat-type-scale min-h-0 flex-1 overflow-clip">
          <Suspense>{children}</Suspense>
        </div>
      </div>
    </AdminAuthBoundary>
  )
}
