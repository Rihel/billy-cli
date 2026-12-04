'use client'

import { DatabaseIcon } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@repo/ui'
import { usageBreakdownRows, usageTotalText } from './format'

/**
 * 一条答复的**本轮用量**：胶囊（`▤ 8.8M tok`）+ 点击气泡看构成。
 *
 * 与输入区那颗胶囊的分工：这颗回答"**这一轮**花了多少"，输入区那行是"整个会话累计"。
 * 气泡里的行与输入区那颗共用 `usageBreakdownRows`（缓存命中 / 未缓存输入 / 缓存读取 /
 * 缓存写入 / 输出），所以两处的口径不会各写一套后漂移。
 *
 * 为什么不显示"提供方 / 模型"（DSH 有那一行）：`data-run-usage` 里只有 token 与步数，
 * 没有 provider/model；要显示得让服务端把 run 的模型并进用量块 —— 那是加数据，不是调样式，
 * 等要做的时候一起（历史轮次尤其要按轮取，不能拿"当前选的模型"顶替）。
 */
export function MessageUsage({
  usage,
  modelRef,
}: {
  usage: Record<string, unknown> | null
  /** 这一轮用的模型（`providerSlug/modelKey`）；历史里从 `usage.modelRef` 重建 */
  modelRef?: string | null
}) {
  const total = usageTotalText(usage)
  const rows = usageBreakdownRows(usage)
  if (!total) return null

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="flex shrink-0 items-center gap-1 rounded-md px-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
            aria-label="本轮用量明细"
            title={total.exact}
          >
            <DatabaseIcon className="size-3" aria-hidden />
            <span className="tabular-nums">{total.value}</span>
          </button>
        }
      />
      <PopoverContent side="top" align="start" sideOffset={6} className="w-72 gap-0 p-3">
        <div className="flex items-center justify-between gap-3">
          <span className="flex items-center gap-1.5 font-medium">
            <DatabaseIcon className="size-3.5 text-muted-foreground" aria-hidden />
            本轮用量
          </span>
          <span className="font-medium tabular-nums" title={total.exact}>
            {total.value}
          </span>
        </div>
        {modelRef ? (
          <div className="mt-2 flex items-baseline justify-between gap-3 border-t border-border/60 pt-2">
            <dt className="text-muted-foreground">提供方 / 模型</dt>
            <dd className="min-w-0 truncate font-mono text-[11px]" title={modelRef}>
              {modelRef}
            </dd>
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
