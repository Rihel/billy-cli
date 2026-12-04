import { describe, expect, it } from 'vitest'
import {
  cacheHitPercentText,
  cacheHitPercentValue,
  parseChatError,
  relativeTimeText,
  compactNumber,
  durationText,
  exactNumberText,
  tokenText,
  totalTokensOf,
  uncachedInputTokens,
  usageBreakdownRows,
  usageCurrentLine,
  usageDetailSegments,
  usageSummarySegments,
  usageSpeedText,
  usageSummaryText,
  usageTurnLine,
} from '../src/app/(app)/(standalone)/main/ai/chat/format.ts'

/**
 * 统计行的数字与文案格式化。
 *
 * 用户看到的现象是"统计数字不对"，所以这里把口径钉死：
 * k / m 缩写、一位小数、去掉多余的 `.0`、缓存命中用**百分比**、缺失显示 `—`（**不编造 0**）。
 */

const USAGE = {
  inputTokens: 4464,
  outputTokens: 218,
  totalTokens: 4682,
  cacheReadTokens: 2816,
  reasoningTokens: 120,
  stepCount: 2,
  durationMs: 1234,
}

describe('parseChatError', () => {
  it('服务端 JSON 信封：只取 message，并保留 code', () => {
    expect(
      parseChatError(
        new Error('{"code":3306,"message":"该会话已有正在进行中的对话，请稍候","requestId":"x"}'),
      ),
    ).toEqual({ code: 3306, message: '该会话已有正在进行中的对话，请稍候' })
  })

  it('网关包了一层前缀：仍能从花括号里解析出信封', () => {
    expect(parseChatError(new Error('HTTP 409: {"code":3310,"message":"本次对话超时"}'))).toEqual({
      code: 3310,
      message: '本次对话超时',
    })
  })

  it('不是 JSON（网络错误 / HTML）：原样返回，不吞掉排障线索', () => {
    expect(parseChatError(new Error('Failed to fetch'))).toEqual({ message: 'Failed to fetch' })
  })

  it('空错误：给一句明确文案，而不是空字符串', () => {
    expect(parseChatError(undefined).message).toContain('没有返回原因')
  })
})

describe('compactNumber', () => {
  it('小于 1000 原样显示', () => {
    expect(compactNumber(0)).toBe('0')
    expect(compactNumber(7)).toBe('7')
    expect(compactNumber(999)).toBe('999')
  })

  it('千位 / 百万位用 k / m，保留一位小数', () => {
    expect(compactNumber(1000)).toBe('1k')
    expect(compactNumber(3179)).toBe('3.2k')
    expect(compactNumber(29_610)).toBe('29.6k')
    expect(compactNumber(1_250_000)).toBe('1.3m')
    expect(compactNumber(2_000_000)).toBe('2m')
  })

  it('进位后不要出现 `1000k` 这种怪值（自动升级单位）', () => {
    const text = compactNumber(999_960)
    expect(text).toMatch(/m$/)
    expect(text).toBe('1m')
  })

  it('负数（理论上不该有，但要稳定）', () => {
    expect(compactNumber(-3179)).toBe('-3.2k')
  })

  it('缺失 / 非数字 → null（调用方显示"—"，不编造 0）', () => {
    expect(compactNumber(null)).toBeNull()
    expect(compactNumber(undefined)).toBeNull()
    expect(compactNumber(Number.NaN)).toBeNull()
    expect(compactNumber('123')).toBeNull()
  })
})

describe('tokenText / exactNumberText / durationText', () => {
  it('token：缩写，缺失显示 —', () => {
    expect(tokenText(3179)).toBe('3.2k')
    expect(tokenText(null)).toBe('—')
    expect(tokenText(undefined)).toBe('—')
  })

  it('精确值：千分位（悬停提示用）', () => {
    expect(exactNumberText(3179)).toBe('3,179')
    expect(exactNumberText(null)).toBeNull()
  })

  it('耗时：<1s 用毫秒，否则用秒', () => {
    expect(durationText(820)).toBe('820ms')
    expect(durationText(1000)).toBe('1s')
    expect(durationText(1234)).toBe('1.2s')
    expect(durationText(null)).toBe('—')
  })
})

describe('cacheHitPercentText（缓存命中率）', () => {
  it('命中 ÷ 输入，取整百分比（与实测口径一致：DeepSeek 的输入含命中）', () => {
    expect(cacheHitPercentText({ inputTokens: 5991, cacheReadTokens: 4352 })).toBe('73%')
    expect(cacheHitPercentText({ inputTokens: 4520, cacheReadTokens: 2944 })).toBe('65%')
    expect(cacheHitPercentText({ inputTokens: 1650, cacheReadTokens: 1408 })).toBe('85%')
  })

  it('命中 0 是"报了 0"→ 0%；没上报 / 输入为 0 → null（整段不显示，不编造 0%）', () => {
    expect(cacheHitPercentText({ inputTokens: 1000, cacheReadTokens: 0 })).toBe('0%')
    expect(cacheHitPercentText({ inputTokens: 1000 })).toBeNull()
    expect(cacheHitPercentText({ cacheReadTokens: 10 })).toBeNull()
    expect(cacheHitPercentText({ inputTokens: 0, cacheReadTokens: 0 })).toBeNull()
    expect(cacheHitPercentText(null)).toBeNull()
  })
})

describe('totalTokensOf / uncachedInputTokens（胶囊与气泡的取数口径）', () => {
  it('合计优先 `totalTokens`，缺失时回落 `输入 + 输出`', () => {
    expect(totalTokensOf(USAGE)).toBe(4682)
    const { totalTokens: _drop, ...noTotal } = USAGE
    expect(totalTokensOf(noTotal)).toBe(4682)
    expect(totalTokensOf({ inputTokens: 100 })).toBeNull()
    expect(totalTokensOf(null)).toBeNull()
  })

  it('未缓存输入 = 输入 − 缓存读取（输入本身含命中数）', () => {
    expect(uncachedInputTokens(USAGE)).toBe(1648)
    expect(uncachedInputTokens({ inputTokens: 1000 })).toBeNull()
    expect(uncachedInputTokens({ inputTokens: 1000, cacheReadTokens: 0 })).toBe(1000)
  })

  it('命中数大于输入（provider 自相矛盾）→ null，不显示负数', () => {
    expect(uncachedInputTokens({ inputTokens: 100, cacheReadTokens: 150 })).toBeNull()
  })
})

describe('usageSummaryText（右下角胶囊）', () => {
  it('形如 `10.5m tok · 缓存命中 99%`：合计 + 命中率，用 `·` 分开', () => {
    expect(usageSummaryText(USAGE)).toBe('4.7k tok · 缓存命中 63%')
  })

  it('没有缓存命中数据 → 只剩合计（不编造 0%）', () => {
    const { cacheReadTokens: _drop, ...noCache } = USAGE
    expect(usageSummaryText(noCache)).toBe('4.7k tok')
  })

  it('只有命中数、没有合计 → `— tok` 占位（行仍出现，表示"这轮有账只是缺数"）', () => {
    expect(usageSummaryText({ inputTokens: 1000, cacheReadTokens: 500 })).toBe(
      '— tok · 缓存命中 50%',
    )
  })

  it('没有用量（还没跑过）→ null（整行不渲染）', () => {
    expect(usageSummaryText(null)).toBeNull()
  })
})

describe('usageSummarySegments（分段渲染：数字要做滚动动画）', () => {
  /** 把分段拼回整串（渲染层就是按段渲染的） */
  const join = (segments: ReturnType<typeof usageSummarySegments>): string =>
    (segments ?? [])
      .map((segment) => (segment.kind === 'text' ? segment.text : segment.format(segment.value)))
      .join('')

  /** 取数字段的值（文本段跳过） */
  const valuesOf = (segments: ReturnType<typeof usageSummarySegments>): number[] =>
    (segments ?? []).flatMap((segment) => (segment.kind === 'number' ? [segment.value] : []))

  it('分段拼回来必须与 `usageSummaryText` 一模一样（一处口径，两种用法不漂移）', () => {
    expect(join(usageSummarySegments(USAGE))).toBe(usageSummaryText(USAGE))
    const { cacheReadTokens: _drop, ...noCache } = USAGE
    expect(join(usageSummarySegments(noCache))).toBe(usageSummaryText(noCache))
    expect(join(usageSummarySegments({ stepCount: 1 }))).toBe('— tok')
  })

  it('合计与命中率是数字段（这些才滚动）；命中率给未取整的比例', () => {
    const values = valuesOf(usageSummarySegments(USAGE))
    expect(values[0]).toBe(4682)
    const percent = cacheHitPercentValue(USAGE)
    expect(percent).not.toBeNull()
    // 分段里的数字段必须就是纯函数算出的那个比例（取整放在显示层）
    expect(values[1]).toBeCloseTo(percent ?? 0, 5)
  })

  it('命中率缺失 → 少一个数字段（整段不出现）', () => {
    const { cacheReadTokens: _drop, ...noCache } = USAGE
    expect(valuesOf(usageSummarySegments(noCache))).toHaveLength(1)
  })

  it('没有用量 → null（整行不渲染，没有动画可做）', () => {
    expect(usageSummarySegments(null)).toBeNull()
  })
})

describe('usageBreakdownRows（点击气泡的四行明细）', () => {
  it('缓存命中 → 未缓存输入 → 缓存读取 → 缓存写入 → 输出；值走紧凑写法，精确值放 exact', () => {
    expect(usageBreakdownRows({ ...USAGE, cacheWriteTokens: 512 })).toEqual([
      { key: 'cache-hit', label: '缓存命中', value: '63%', exact: '63%' },
      { key: 'uncached-input', label: '未缓存输入', value: '1.6k tok', exact: '1,648 tok' },
      { key: 'cache-read', label: '缓存读取', value: '2.8k tok', exact: '2,816 tok' },
      { key: 'cache-write', label: '缓存写入', value: '512 tok', exact: '512 tok' },
      { key: 'output', label: '输出', value: '218 tok', exact: '218 tok' },
    ])
  })

  it('没上报缓存写入 → 那一行不出现（不编造 0）', () => {
    const { cacheWriteTokens: _drop, ...noWrite } = { ...USAGE, cacheWriteTokens: 512 }
    expect(usageBreakdownRows(noWrite).some((row) => row.key === 'cache-write')).toBe(false)
  })

  it('没上报命中 → 两行整段不出现（不编造 0）', () => {
    const { cacheReadTokens: _drop, ...noCache } = USAGE
    expect(usageBreakdownRows(noCache).map((row) => row.key)).toEqual(['output'])
  })

  it('没有输出 → 没有"输出"那行；没有用量 → 空数组', () => {
    expect(
      usageBreakdownRows({ inputTokens: 100, cacheReadTokens: 40 }).map((row) => row.key),
    ).toEqual(['cache-hit', 'uncached-input', 'cache-read'])
    expect(usageBreakdownRows(null)).toEqual([])
  })
})

describe('usageTurnLine（气泡底部的轮次概览）', () => {
  it('`N 轮 · M 步 · 累计耗时 X`', () => {
    expect(usageTurnLine(USAGE, 3)).toBe('3 轮 · 2 步 · 累计耗时 1.2s')
  })

  it('耗时缺失 → 少一段；stepCount 缺失 → 0 步', () => {
    expect(usageTurnLine({ inputTokens: 100, outputTokens: 5 }, 1)).toBe('1 轮 · 0 步')
  })
})

describe('usageCurrentLine（气泡底部的本轮明细）', () => {
  it('`本轮：输入 … · 输出 … · …`（与 `usageDetailSegments` 同一套字段口径）', () => {
    const current = {
      inputTokens: 100,
      outputTokens: 5,
      totalTokens: 105,
      stepCount: 1,
      durationMs: 500,
    }
    expect(usageCurrentLine(current)).toBe('本轮：输入 100 · 输出 5 · 耗时 500ms')
  })

  it('拿不到本轮（这一轮第一步还没跑完）→ null，那一行不出现', () => {
    expect(usageCurrentLine(null)).toBeNull()
  })
})

describe('usageDetailSegments（精确值，千分位）', () => {
  it('逐段校验：每段内容正确、没有多余空白', () => {
    // 逐段断言（而不是比对整串）：分隔符固定是 ` · `，任一段带多余空格都会在这里露出来
    expect(usageDetailSegments(USAGE)).toEqual([
      '输入 4,464',
      '输出 218',
      '缓存命中 63%（2,816）',
      '推理 120',
      '耗时 1.2s',
    ])
  })

  it('缺失的项整段不出现（缓存 / 推理没上报就没有那一段）', () => {
    expect(
      usageDetailSegments({
        inputTokens: 100,
        outputTokens: 5,
        totalTokens: 105,
        stepCount: 1,
        durationMs: 500,
      }),
    ).toEqual(['输入 100', '输出 5', '耗时 500ms'])
  })
})

describe('relativeTimeText（会话列表的相对时间）', () => {
  const now = Date.parse('2026-10-01T18:00:00.000Z')

  it('分钟以内一律「刚刚」（不显示 0 秒前 / 负值）', () => {
    expect(relativeTimeText('2026-10-01T18:00:00.000Z', now)).toBe('刚刚')
    expect(relativeTimeText('2026-10-01T17:59:01.000Z', now)).toBe('刚刚')
    // 未来时间（时钟漂移）：也按刚刚，不出现"-3 分钟前"
    expect(relativeTimeText('2026-10-01T18:05:00.000Z', now)).toBe('刚刚')
  })

  it('秒 / 分钟 / 小时按用户口径给中文相对值', () => {
    expect(relativeTimeText('2026-10-01T17:58:30.000Z', now)).toBe('1 分钟前')
    expect(relativeTimeText('2026-10-01T17:35:00.000Z', now)).toBe('25 分钟前')
    expect(relativeTimeText('2026-10-01T15:00:00.000Z', now)).toBe('3 小时前')
  })

  it('超过一天给「N 天前」，超过一周回落成日期（同年省略年份）', () => {
    expect(relativeTimeText('2026-09-29T18:00:00.000Z', now)).toBe('2 天前')
    // 日期部分按**本地时区**取：这里用"本地正午"写用例，跨时区都稳定
    expect(relativeTimeText('2026-09-20T12:00:00', now)).toBe('9月20日')
    expect(relativeTimeText('2025-12-31T12:00:00', now)).toBe('2025年12月31日')
  })

  it('认不出的输入返回 null（调用方不显示，不编造时间）', () => {
    expect(relativeTimeText(null, now)).toBeNull()
    expect(relativeTimeText(undefined, now)).toBeNull()
    expect(relativeTimeText('不是时间', now)).toBeNull()
  })

  it('接受 Date 实例（历史合成路径传的是 Date）', () => {
    expect(relativeTimeText(new Date('2026-10-01T17:00:00.000Z'), now)).toBe('1 小时前')
  })
})

describe('usageSpeedText（均速）', () => {
  it('累计 token ÷ 累计耗时，按秒算', () => {
    expect(usageSpeedText({ totalTokens: 1000, durationMs: 4000 })).toBe('250 tok/s')
  })

  it('没有耗时 / 耗时为 0 时不给数字（不编造）', () => {
    expect(usageSpeedText({ totalTokens: 1000 })).toBeNull()
    expect(usageSpeedText({ totalTokens: 1000, durationMs: 0 })).toBeNull()
    expect(usageSpeedText({ durationMs: 4000 })).toBeNull()
  })

  it('上万级用 k 缩写', () => {
    expect(usageSpeedText({ totalTokens: 253_000, durationMs: 1000 })).toBe('253k tok/s')
  })
})
