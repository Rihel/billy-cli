'use client'

import { DatabaseIcon } from 'lucide-react'
import { Button, Popover, PopoverContent, PopoverTrigger } from '@repo/ui'
import { AnimatedNumber } from '@/components/animated-number'
import {
  usageBreakdownRows,
  usageCurrentLine,
  usageCurrentLineExact,
  usageSummarySegments,
  usageTotalText,
} from './format'

/**
 * 输入框右下角的**会话累计用量**：一颗胶囊（`10.5m tok · 缓存命中 99%`），点击弹出明细气泡。
 *
 * 形态是 2026-12-03 用户定的：行内只留"一共多少 token、缓存命中率多少"两个数，
 * 轮 / 步 / 未缓存输入 / 缓存读取 / 输出 / 本轮明细都收进点击气泡 —— 底栏不必再被
 * 一行长文案（`3 轮 12 步，输入 4.5k，输出 218…`）撑满，窄屏也不会只剩省略号。
 *
 * 数字仍走 {@link AnimatedNumber} **滚动到新值**：实时用量每步来一条（`data-step-usage`），
 * 收尾值（`data-run-usage`）往往紧跟最后一步、不到一秒就到达 —— 直接换数字会"啪"地跳，
 * 滚动既能表达"在涨"，也不会让两个几乎同时到达的值看起来像刷了两次。
 *
 * 分工：文案口径在 `format.ts` 的纯函数（`usageSummarySegments` / `usageBreakdownRows` …，有单测），
 * 这里只管排版、动画与开合；气泡里的值同样是**紧凑写法**（`271.9K tok`），
 * 要逐位对账时悬停看精确值（`title`）—— 2026-12-04 用户口径「数字可读性」。
 */
export function UsageLine({
  usage,
  current,
}: {
  /** 会话**累计**用量（胶囊显示的就是它） */
  usage: Record<string, unknown> | null
  /** 本轮用量（只进气泡顶部那一行；拿不到就没有那一段） */
  current: Record<string, unknown> | null
}) {
  const segments = usageSummarySegments(usage)
  if (!segments) return null
  const rows = usageBreakdownRows(usage)
  const total = usageTotalText(usage)
  const currentLine = usageCurrentLine(current)
  const currentExact = usageCurrentLineExact(current)

  return (
    <Popover>
      <PopoverTrigger
        render={
          /**
           * 用 `Button` 的 `outline` + `xs` 而不是手写 `<button>`：管理台设计语言要求
           * 控件一律走组件库；外观恰好就是截图里那颗浅底小胶囊。
           * 文字走前景色、只有图标是 muted（参考图如此）：胶囊在底栏里是"可点的数"，
           * 太淡会看不出能点；主操作仍是右边的发送 / 停止。
           * （`Button` 底层是 base-ui 的 `button`，默认 `type="button"`，在输入区表单里不会误提交。）
           */
          <Button
            variant="outline"
            size="xs"
            aria-label="Token 用量明细"
            className="min-w-0 gap-1.5"
          />
        }
      >
        <DatabaseIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="truncate tabular-nums">
          {segments.map((segment, index) =>
            segment.kind === 'text' ? (
              <span key={index}>{segment.text}</span>
            ) : (
              <AnimatedNumber
                key={index}
                value={segment.value}
                format={segment.format}
                durationMs={600}
              />
            ),
          )}
        </span>
      </PopoverTrigger>
      {/* 向上、靠右展开：胶囊在输入区右下角，往上弹才不会被底栏裁掉 */}
      <PopoverContent side="top" align="end" sideOffset={6} className="w-80 gap-0 p-3">
        <div className="flex items-center justify-between gap-3">
          <span className="flex items-center gap-1.5 font-medium">
            <DatabaseIcon className="size-3.5 text-muted-foreground" aria-hidden />
            Token 用量
          </span>
          <span className="font-medium tabular-nums" title={total?.exact}>
            {total?.value ?? '—'}
          </span>
        </div>
        {/*
          气泡只回答"这些 token 是怎么花的"：
          - **累计**明细（缓存命中 / 未缓存输入 / 缓存读取 / 输出）——合计已经在上面的表头；
          - **本轮**那一行放最上面（2026-12-04 用户口径「有些放上面」）：先看刚发生的一轮，
            再看累计构成，顺序与使用时的注意力一致。
          「N 轮 · M 步 · 累计耗时」**从气泡里去掉了**：卡片下方那行统计已经有了，
          同一组数字出现两次只会让人怀疑哪个是准的。
        */}
        {currentLine ? (
          <div className="mt-2 border-t border-border/60 pt-2 text-xs leading-5 text-muted-foreground">
            <p title={currentExact ?? undefined}>{currentLine}</p>
          </div>
        ) : null}
        {rows.length > 0 ? (
          <dl className="mt-2 flex flex-col gap-1 border-t border-border/60 pt-2">
            {rows.map((row) => (
              <div key={row.key} className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground">{row.label}</dt>
                <dd className="tabular-nums" title={row.exact}>
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
