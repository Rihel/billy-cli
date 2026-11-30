'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { cn } from '@repo/ui'
import { useStickToBottomContext } from '@repo/ui/components/ai-elements/conversation.tsx'
import type { ChatTurn } from './chat-turns'
import { activeTurnIndexAt, readingLineAt, turnPreviewOf } from './turn-rail'

/** 点某一轮后，正文顶部留出的呼吸空间 */
const TURN_LANDING_OFFSET = 24
/** 当前轮离轨道上下沿少于这个距离才自动挪轨道 */
const TURN_FOLLOW_PADDING = 24
/** 轨道最大高度（轮次多时在轨道内滚动，不压缩节距） */
const RAIL_MAX_HEIGHT = 420
/** 轨道两端渐隐的带宽 */
const FADE_PX = 24
/** 预览卡高度（问句 1 行 + 回答最多 3 行）：用来把卡片钳在轨道视野里 */
const PREVIEW_HEIGHT = 100

const prefersReducedMotion = (): boolean =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

/**
 * 右侧「轮次指示器」：每轮一根短横条，当前阅读轮加深，悬停浮出预览，点击跳到该轮。
 *
 * 形态与交互移植自 DSH web 的 `TurnNavigator`（`packages/client/ui-chat/src/client/chat/`）：
 *
 * - **节距固定**：每轮占 10px，不随轮数压缩；轮次多时在轨道内滚动（隐藏滚动条 + 两端渐隐），
 *   当前轮自动居中 —— 压缩间距会让轮次一多就叠成一团，失去"一眼看全"的意义。
 * - **三档状态**：静止 12px 宽、悬停 / 预览 18px、当前 20px（主色）；键盘聚焦走品牌色。
 * - **当前轮**：阅读线 = 滚动区顶 + `min(96px, 20% 视口高)`，取线之上最近的一轮；
 *   读长回答时视口里可能没有用户气泡，按"线之上"取才不会来回跳。
 * - **点击**：正文滚到该轮、顶部留 24px；轨道距右边缘 16px（不贴边，`right-4`），
 *   正文右侧由 `ConversationContent` 预留 48px（`pr-12`），窄栏也不会压字。
 *
 * 只在 ≥2 轮且非手机（`sm` 起）时出现：一轮没有导航意义，手机上悬停预览也不成立。
 */
export function TurnNavigator({ turns }: { turns: readonly ChatTurn[] }) {
  const { scrollRef } = useStickToBottomContext()
  const [activeIndex, setActiveIndex] = useState(0)
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)
  const [frame, setFrame] = useState({ top: 0, height: 0, scrollHeight: 0 })
  const [railMaxHeight, setRailMaxHeight] = useState(RAIL_MAX_HEIGHT)
  const frameRef = useRef<HTMLDivElement | null>(null)
  const markRefs = useRef<Array<HTMLButtonElement | null>>([])
  /** 指针在轨道上时不自动挪轨道，否则 mark 会从手底下滑走 */
  const pointerInsideRef = useRef(false)
  const visible = turns.length >= 2

  /** 当前轮：跟随正文滚动，按阅读线取最近的一轮 */
  useEffect(() => {
    if (!visible) return
    const scroller = scrollRef.current
    if (scroller === null) return
    let frameId = 0
    const measure = () => {
      frameId = 0
      const height = scroller.clientHeight
      if (height === 0) return
      const line = readingLineAt(scroller.getBoundingClientRect().top, height)
      const rows = scroller.querySelectorAll<HTMLElement>('[data-turn-index]')
      const tops = Array.from(rows, (row) => row.getBoundingClientRect().top)
      if (tops.length === 0) return
      setActiveIndex(activeTurnIndexAt(tops, line))
    }
    const schedule = () => {
      if (frameId !== 0) return
      frameId = window.requestAnimationFrame(measure)
    }
    measure()
    scroller.addEventListener('scroll', schedule, { passive: true })
    const observer = new ResizeObserver(schedule)
    observer.observe(scroller)
    // 内容长高（流式输出 / 展开工具卡）不一定触发滚动，但阅读线会跟着变
    const content = scroller.firstElementChild
    if (content !== null) observer.observe(content)
    return () => {
      scroller.removeEventListener('scroll', schedule)
      observer.disconnect()
      if (frameId !== 0) window.cancelAnimationFrame(frameId)
    }
  }, [scrollRef, turns.length, visible])

  /** 轨道高度：跟随会话区高度收口（底部给正文留 64px 余量，不压到滚动按钮） */
  useEffect(() => {
    if (!visible) return
    const scroller = scrollRef.current
    const root = scroller?.parentElement ?? null
    if (root === null) return
    const measure = () =>
      setRailMaxHeight(Math.max(0, Math.min(RAIL_MAX_HEIGHT, root.clientHeight - 64)))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(root)
    return () => observer.disconnect()
  }, [scrollRef, visible])

  /** 轨道自身度量：两端渐隐与预览卡钳位都要用 */
  useEffect(() => {
    const element = frameRef.current
    if (element === null) return
    const measure = () =>
      setFrame({
        top: element.scrollTop,
        height: element.clientHeight,
        scrollHeight: element.scrollHeight,
      })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [visible, turns.length, railMaxHeight])

  /** 当前轮离开轨道视野（留 24px 余量）时把它挪回中间 */
  useEffect(() => {
    if (!visible || pointerInsideRef.current) return
    const element = frameRef.current
    const mark = markRefs.current[activeIndex]
    if (element === null || mark === undefined || mark === null) return
    const center = mark.offsetTop + mark.offsetHeight / 2
    const viewTop = element.scrollTop
    const viewBottom = viewTop + element.clientHeight
    if (center >= viewTop + TURN_FOLLOW_PADDING && center <= viewBottom - TURN_FOLLOW_PADDING) {
      return
    }
    element.scrollTo({
      top: Math.max(0, center - element.clientHeight / 2),
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    })
  }, [activeIndex, frame.height, turns.length, visible])

  const jumpTo = useCallback(
    (index: number) => {
      const scroller = scrollRef.current
      if (scroller === null) return
      const row = scroller.querySelector<HTMLElement>(`[data-turn-index="${index}"]`)
      if (row === null) return
      const target =
        scroller.scrollTop +
        row.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top -
        TURN_LANDING_OFFSET
      scroller.scrollTo({
        top: Math.max(0, target),
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      })
      // 平滑滚动途中 activeIndex 会经过中间轮次；点击的这一轮先亮，结束再以阅读线为准
      setActiveIndex(index)
    },
    [scrollRef],
  )

  if (!visible) return null

  const fadeTop = frame.top > 1
  const fadeBottom = frame.top < frame.scrollHeight - frame.height - 1
  const mask =
    fadeTop && fadeBottom
      ? `linear-gradient(to bottom, transparent 0, #000 ${FADE_PX}px, #000 calc(100% - ${FADE_PX}px), transparent 100%)`
      : fadeTop
        ? `linear-gradient(to bottom, transparent 0, #000 ${FADE_PX}px, #000 100%)`
        : fadeBottom
          ? `linear-gradient(to bottom, #000 0, #000 calc(100% - ${FADE_PX}px), transparent 100%)`
          : undefined
  // 预览只在悬停时算这一条：流式输出每帧都会重建 turns，全量预计算会随轮数越来越慢
  const previewTurn = previewIndex === null ? undefined : turns[previewIndex]
  const preview = previewTurn === undefined ? undefined : turnPreviewOf(previewTurn)
  const previewMark = previewIndex === null ? null : (markRefs.current[previewIndex] ?? null)
  const previewTop =
    previewMark === null
      ? 0
      : Math.max(
          0,
          Math.min(
            Math.max(0, frame.height - PREVIEW_HEIGHT),
            previewMark.offsetTop + previewMark.offsetHeight / 2 - frame.top - PREVIEW_HEIGHT / 2,
          ),
        )

  return (
    <nav
      aria-label="轮次导航"
      className="absolute top-1/2 right-4 z-10 hidden w-7 -translate-y-1/2 sm:block"
      onPointerEnter={() => {
        pointerInsideRef.current = true
      }}
      onPointerLeave={() => {
        pointerInsideRef.current = false
        setPreviewIndex(null)
      }}
    >
      <div
        ref={frameRef}
        onScroll={(event) => {
          const element = event.currentTarget
          setFrame({
            top: element.scrollTop,
            height: element.clientHeight,
            scrollHeight: element.scrollHeight,
          })
        }}
        className="no-scrollbar overflow-y-auto overscroll-contain"
        style={{
          maxHeight: railMaxHeight,
          ...(mask === undefined ? {} : { maskImage: mask, WebkitMaskImage: mask }),
        }}
      >
        <div className="relative">
          {turns.map((turn, index) => (
            <button
              key={turn.key}
              ref={(element) => {
                markRefs.current[index] = element
              }}
              type="button"
              // 热区 10px 高（一个节距），视觉上的 tick 只有 2px —— 鼠标不必精确指到线上
              className="group flex h-2.5 w-full cursor-pointer items-center justify-end rounded-sm focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
              aria-label={`跳到第 ${index + 1} 轮`}
              aria-current={index === activeIndex ? 'true' : undefined}
              onPointerMove={() => setPreviewIndex(index)}
              onFocus={() => setPreviewIndex(index)}
              onBlur={() => setPreviewIndex(null)}
              onClick={() => jumpTo(index)}
            >
              <span
                aria-hidden
                className={cn(
                  'h-0.5 rounded-full bg-border transition-[width,background-color] duration-150',
                  index === activeIndex
                    ? 'w-5 bg-foreground'
                    : index === previewIndex
                      ? 'w-[18px] bg-muted-foreground'
                      : 'w-3',
                  // 键盘聚焦时 tick 用品牌色（与 hover / active 区分开，见 DSH 的同款取舍）
                  'group-focus-visible:w-5 group-focus-visible:bg-brand',
                )}
              />
            </button>
          ))}
        </div>
      </div>
      {preview !== undefined && (
        <div
          role="tooltip"
          className="pointer-events-none absolute right-full mr-2.5 max-h-[100px] w-[300px] max-w-[calc(100cqw_-_80px)] overflow-hidden rounded-xl border border-border bg-popover px-3 py-2.5 shadow-lg"
          style={{ top: previewTop }}
        >
          <p className="line-clamp-1 text-sm font-medium">
            {preview.prompt || `第 ${(previewIndex ?? 0) + 1} 轮`}
          </p>
          {preview.response !== '' && (
            <p className="mt-1 line-clamp-3 text-xs text-muted-foreground">{preview.response}</p>
          )}
        </div>
      )}
    </nav>
  )
}
