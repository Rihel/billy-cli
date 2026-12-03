'use client'

import Link from 'next/link'
import { ArrowLeftIcon } from 'lucide-react'
import { Button } from '@repo/ui'
import { Pages } from '@/lib/constants'

/**
 * 「返回管理台」：会话页没有全局顶栏，这是回到「管理」分区**唯一常驻**的入口。
 *
 * 2026-12-03：原先是一个「会话 / 管理」两等分的切换轨道。但会话页永远只可能在「会话」
 * 这一侧 —— 轨道里一半恒定选中、另一半是唯一有用的，等于用两格宽换一个箭头。
 * 换成箭头后：含义更直白（"回去"而不是"切分区"），横向空间还给标题。
 *
 * 三处共用：会话栏顶行、会话栏收起后标题左边的图标组、手机「会话列表」抽屉。
 * 任何形态下都走得出去，所以它必须只有一份实现。
 */
export function BackToAdmin({
  className,
  onNavigate,
}: {
  className?: string
  onNavigate?: () => void
}) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      className={className}
      nativeButton={false}
      render={
        <Link
          href={Pages.dashboard}
          aria-label="返回管理台"
          title="返回管理台"
          onClick={onNavigate}
        >
          <ArrowLeftIcon className="size-4" />
        </Link>
      }
    />
  )
}
