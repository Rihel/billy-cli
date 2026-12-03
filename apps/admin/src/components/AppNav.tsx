'use client'

import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import type { ComponentType } from 'react'
import {
  ChevronDownIcon,
  LayoutDashboardIcon,
  LogOutIcon,
  MessagesSquareIcon,
  TerminalSquareIcon,
  UserRoundIcon,
} from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  UserAvatar,
  cn,
  useStorageUrl,
} from '@repo/ui'
import { logoutAction } from '@/actions/auth.actions'
import { AppName, Pages } from '@/lib/constants'
import { removeToken } from '@/lib/server-client'
import { sectionOf, type AppSectionKey } from '@/lib/sections'
import { useAuthStore } from '@/stores/auth.store'

/**
 * 顶层导航的**三块零件**：品牌、会话 / 管理切换、账号菜单。
 *
 * 为什么从 `AppTopBar` 里拆出来（2026-12-03）：会话页取消了全局顶栏，导航下沉到左侧栏
 * （见 `chat/layout.tsx` 的说明），但**切换与账号只能有一份实现** —— 顶栏和管理台共用一份、
 * 会话栏再抄一份的话，"哪个算激活""切过去落在哪一页""退出登录清哪几样"迟早各走各的。
 * 这里拆成零件，管理台侧栏、会话页左栏与技能编辑器工具条各自组合，行为同一份。
 */

export type AppSection = {
  key: AppSectionKey
  label: string
  /** 该分区的落点地址（从别的分区切过来时进入这一页） */
  href: string
  icon: ComponentType<{ className?: string }>
}

/**
 * **顶层菜单**：只有两项，顺序即主次。
 *
 * - 「会话」是日常工作面（AI 对话工作台）—— 放在前、默认高亮的那一侧；
 * - 「管理」是配置面（控制台 / AI 配置 / 运维监控 / 系统设置），组内层级交给左侧菜单
 *   （`AppMenu` 的四组）表达，**不再往顶层拆**：拆成「监控」「系统」会变成五六个并列入口，
 *   每个都低频，反而让高频的会话更难找。
 *
 * 这条划分的依据是「谁天天用、谁偶尔用」：会话每天几十次，配置页一周几次。
 */
export const APP_SECTIONS: AppSection[] = [
  { key: 'chat', label: '会话', href: Pages.chat, icon: MessagesSquareIcon },
  { key: 'console', label: '管理', href: Pages.dashboard, icon: LayoutDashboardIcon },
]

/**
 * 品牌标记：品牌方块 + 应用名。
 *
 * `href` 传 `null` 时渲染成非交互元素 —— 会话页左栏用它：那里的品牌旁边就是「会话 / 管理」
 * 切换，再让点 logo 跳管理台会变成一次意料之外的导航（顶栏上的语义保留：点它回管理台根）。
 */
export function AppBrand({
  showName = true,
  href = Pages.dashboard,
  className,
}: {
  showName?: boolean
  href?: string | null
  className?: string
}) {
  const content = (
    <>
      <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-brand text-white">
        <TerminalSquareIcon className="size-4" strokeWidth={2.2} />
      </span>
      {showName ? (
        <span className="font-heading min-w-0 truncate text-[13px] font-semibold tracking-tight group-data-[collapsible=icon]:hidden">
          {AppName}
        </span>
      ) : null}
    </>
  )
  const base = cn(
    'flex min-w-0 items-center gap-2 rounded-md focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-hidden',
    // 侧栏收起到图标导轨时只留方块：`Sidebar` 根节点带 `group` + `data-collapsible=icon`
    'group-data-[collapsible=icon]:justify-center',
    className,
  )
  return href ? (
    <Link href={href} className={base}>
      {content}
    </Link>
  ) : (
    <div className={base}>{content}</div>
  )
}

/** 切换的三种排布：顶栏一行 / 侧栏整行两等分 / 收起态两根竖排图标 */
export type SectionSwitchVariant = 'bar' | 'block' | 'icons'

const SECTION_TRACK: Record<SectionSwitchVariant, string> = {
  bar: 'flex shrink-0 items-center gap-0.5 rounded-lg bg-surface-3 p-0.5',
  // 侧栏底色是 `surface-3`：轨道用相邻的 `surface-2` 拉开一档（浅色更亮、深色更暗，两套都读作凹槽）
  block: 'flex w-full items-center gap-0.5 rounded-lg bg-surface-2 p-0.5',
  icons: 'flex shrink-0 flex-col items-center gap-0.5',
}

const SECTION_ITEM: Record<SectionSwitchVariant, string> = {
  bar: 'flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs',
  block: 'flex h-7 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md px-2 text-xs',
  icons: 'flex size-8 items-center justify-center rounded-md',
}

/**
 * 「会话 / 管理」顶层切换。
 *
 * 用 `<Link>` 而不是 `SegmentedControl`：后者是**表单式单选组**（RadioGroup），拿来做导航
 * 会丢掉中键新开、右键复制地址、状态栏预览这些链接能力。视觉配方与它一致，只是换成链接语义。
 *
 * **当前分区不渲染成链接**：在「管理」里点「管理」不该被弹回控制台（可能正在填一张表单 /
 * 停在某个详情页），在「会话」里点「会话」也不该中断当前会话 —— 选中态只作位置指示。
 */
export function SectionSwitch({
  variant = 'bar',
  className,
}: {
  variant?: SectionSwitchVariant
  className?: string
}) {
  const pathname = usePathname()
  const activeKey = sectionOf(pathname)

  return (
    <nav aria-label="顶层菜单" className={cn(SECTION_TRACK[variant], className)}>
      {APP_SECTIONS.map((section) => {
        const active = section.key === activeKey
        const Icon = section.icon
        const itemClass = cn(
          SECTION_ITEM[variant],
          'transition-colors',
          active
            ? 'bg-brand/12 font-medium text-brand'
            : 'text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-hidden',
        )
        const content = (
          <>
            <Icon className="size-3.5 shrink-0" />
            {variant === 'icons' ? null : <span className="min-w-0 truncate">{section.label}</span>}
          </>
        )
        return active ? (
          <span
            key={section.key}
            aria-current="page"
            aria-label={section.label}
            className={itemClass}
          >
            {content}
          </span>
        ) : (
          <Link
            key={section.key}
            href={section.href}
            aria-label={variant === 'icons' ? section.label : undefined}
            className={itemClass}
          >
            {content}
          </Link>
        )
      })}
    </nav>
  )
}

/**
 * 账号菜单（头像 + 名字 + 个人中心 / 退出登录）。
 *
 * 退出登录的三步必须只有一份：清本地状态 → 并行清 token / 服务端会话 / httpOnly cookie →
 * 全量导航到登录页（绕开客户端路由缓存导致的旧 cookie 弹回）。
 *
 * `compact` 给会话页收起态（56px 导轨）用：只剩头像，名字与箭头都不渲染。
 */
export function AccountMenu({
  compact = false,
  className,
}: {
  compact?: boolean
  className?: string
}) {
  const router = useRouter()
  const { adminInfo, authEnabled, clear } = useAuthStore()
  // 桶私有：头像 key 走短时预签名
  const avatarUrl = useStorageUrl(adminInfo?.avatar)

  const exit = async () => {
    // 先清本地状态，避免残留渲染
    clear()
    // 并行清理：localStorage token + 服务端会话撤销 + httpOnly cookie（任一失败不阻塞退出）
    await Promise.allSettled([removeToken(), logoutAction()])
    // 全量导航到登录页：新请求必然携带已删除的 cookie，绕开客户端路由缓存导致的旧 cookie 弹回
    window.location.href = Pages.login
  }

  /** 未启用登录体系时没有账号可管（与顶栏原行为一致：整块不渲染） */
  if (!authEnabled) return null

  const displayName = adminInfo?.realName || adminInfo?.email || '个人中心'

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className={cn(
              'flex items-center rounded-md text-xs text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-hidden',
              compact ? 'size-8 justify-center' : 'h-8 max-w-full gap-1.5 pr-1.5 pl-1',
              className,
            )}
          >
            <UserAvatar src={avatarUrl ?? null} name={displayName} size="sm" shape="rounded" />
            {compact ? null : (
              <>
                <span className="hidden min-w-0 flex-1 truncate text-left sm:block">
                  {displayName}
                </span>
                <ChevronDownIcon className="size-3.5 shrink-0" />
              </>
            )}
          </button>
        }
      />
      <DropdownMenuContent align="end" className="w-44">
        <DropdownMenuItem onClick={() => router.push('/main/user-center')}>
          <UserRoundIcon />
          个人中心
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={() => void exit()}>
          <LogOutIcon />
          退出登录
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
