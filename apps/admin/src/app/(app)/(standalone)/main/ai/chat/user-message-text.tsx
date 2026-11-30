'use client'

import { ChevronDownIcon, ChevronUpIcon } from 'lucide-react'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { cn } from '@repo/ui'
import { collapsedMaxHeightOf, isOverflowing, resolveLineHeightPx } from './user-message-clamp'

/**
 * 用户消息正文（纯文本）：默认最多 10 行，超出才给「展开 / 收起」。
 *
 * 折叠按「行高 × 10」实测像素上限 + `scrollHeight` 判溢出，不用 `-webkit-line-clamp`：
 * 用户消息是 `whitespace-pre-wrap`，line-clamp 对用户自己打的换行计数不稳（Safari）。
 * 展开不限高，按钮贴在正文下方右侧（与复制行同一侧），不打断阅读起点。
 */
export function UserMessageText({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
  const [maxHeight, setMaxHeight] = useState<number | null>(null)

  const measure = useCallback(() => {
    const element = ref.current
    if (!element) return
    const style = getComputedStyle(element)
    const lineHeight = resolveLineHeightPx(style.lineHeight, style.fontSize)
    setMaxHeight(collapsedMaxHeightOf(lineHeight))
    setOverflowing(isOverflowing(element.scrollHeight, lineHeight))
  }, [])

  useLayoutEffect(() => {
    measure()
    const element = ref.current
    if (!element) return
    // 宽度变化会改变换行数（窗口拉伸 / 右栏开关 / 切子 agent tab），必须重新量
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [measure, text])

  // 已经展开过就保留入口：窗口变宽后不再溢出时，用户仍可以收回去
  const collapsible = overflowing || expanded

  return (
    <div className="relative space-y-1">
      <p
        ref={ref}
        className={cn(
          'break-words whitespace-pre-wrap lg:break-normal',
          !expanded && 'overflow-hidden',
        )}
        {...(expanded ? {} : { style: { maxHeight: maxHeight ?? undefined } })}
      >
        {text}
      </p>
      {collapsible ? (
        <div className="flex justify-end">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
            className="inline-flex items-center gap-1 rounded text-[11px] text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {expanded ? (
              <ChevronUpIcon className="size-3" />
            ) : (
              <ChevronDownIcon className="size-3" />
            )}
            {expanded ? '收起' : '展开'}
          </button>
        </div>
      ) : null}
    </div>
  )
}
