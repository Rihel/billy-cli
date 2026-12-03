import { fromNow, formatTime } from './dayjs.utils.js'
import type { ConfigType } from './dayjs.utils.js'

/**
 * 数量级的**可读缩写**：大数字不再铺满一列逗号（`1,048,576` → `1M`）。
 *
 * 约定：
 * - 千分位只在 1 万以下保留（`1,234`），再大就换单位 —— 否则一列数字既占宽又难比大小；
 * - 保留一位小数、`.0` 去掉（`1.0M` → `1M`），避免"看起来像精确值"；
 * - `null` / `undefined` 统一 `—`（与表格里的空值一致），不返回 `0` 混淆"没有"与"是零"。
 */
export const compactCount = (value: number | null | undefined): string => {
  if (value === null || value === undefined) return '—'
  const abs = Math.abs(value)
  const trim = (input: number): string => input.toFixed(1).replace(/\.0$/, '')
  if (abs >= 1_000_000_000) return `${trim(value / 1_000_000_000)}B`
  if (abs >= 1_000_000) return `${trim(value / 1_000_000)}M`
  if (abs >= 10_000) return `${trim(value / 1_000)}K`
  return value.toLocaleString()
}

/**
 * 时间的**相对说法**：「3 天前」「2 小时前」。
 *
 * 列表里"2026-11-22 22:48:54"这种精确到秒的时间没人会算，相对时间才回答"新不新"。
 * 精确值仍要能看到：用它配合 `title`（或 `DisplayValue` 的 `relative`）悬停查看。
 */
export const relativeTime = (value: ConfigType): string => {
  if (value === null || value === undefined || value === '') return '—'
  return fromNow(value)
}

/** 绝对时间的紧凑写法（相对时间的悬停补充）：分钟精度，不带秒 */
export const exactTime = (value: ConfigType): string => {
  if (value === null || value === undefined || value === '') return '—'
  return formatTime(value, 'YYYY-MM-DD HH:mm')
}

/**
 * 耗时的**可读说法**：`492ms` / `3.1s` / `2m 05s` / `1h 12m`。
 *
 * 为什么不用统一的毫秒：`6852 ms` 要在脑子里换算成"快 7 秒"，而列表里比较快慢只需要量级。
 * 分 / 秒 / 时三档往上换，保证同一个字段在两张表里说法一致（不要一页 `ms`、一页 `s`）。
 */
export const formatDurationMs = (value: number | null | undefined): string => {
  if (value === null || value === undefined) return '—'
  const ms = Math.max(Math.round(value), 0)
  if (ms < 1000) return `${ms}ms`
  const totalSeconds = ms / 1000
  if (totalSeconds < 60) return `${totalSeconds.toFixed(1)}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = Math.floor(totalSeconds % 60)
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, '0')}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`
}
