/**
 * 数字格式化（纯函数，便于单测）。
 *
 * 为什么要单独一处：token 数量动辄上万，`3179` 这种原始数字排一排既难读也撑破输入框底栏；
 * 统计行统一走这里 → k / m 缩写 + 悬停看精确值（`exactNumberText`）。
 */

/**
 * 紧凑数字：`3179` → `3.2k`、`1250000` → `1.2m`、`999` → `999`（不缩写）、`12000` → `12k`。
 *
 * 三条口径（都有理由）：
 * - **一位小数**：`3.2k` 足够表达量级，再多位是噪声；
 * - **去掉多余的 `.0`**：`12000` 显示 `12k` 而不是 `12.0k`（这是"数字看着对不对"最容易起疑的地方）；
 * - **四舍五入到一位后进位要重新判断**：`999_950` 四舍五入成 `1000.0k` 很怪，
 *   直接升级成 `1m`（所以先按 1000 进制选好单位，再格式化）。
 *
 * `null` / `undefined` / 非数字 → `null`，由调用方决定显示什么（我们显示"—"，**不编造 0**）。
 */
export const compactNumber = (value: unknown): string | null => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const abs = Math.abs(value)
  if (abs < 1000) return String(value)

  const units: Array<{ limit: number; suffix: string }> = [
    { limit: 1_000_000_000, suffix: 'b' },
    { limit: 1_000_000, suffix: 'm' },
    { limit: 1000, suffix: 'k' },
  ]
  let index = units.findIndex((item) => abs >= item.limit)
  if (index < 0) index = units.length - 1

  // 四舍五入到一位小数后可能刚好到 1000（如 999_960 → `1000.0k`）→ 升级到更大单位
  let scaled = value / units[index]!.limit
  if (Math.abs(Number(scaled.toFixed(1))) >= 1000 && index > 0) {
    index -= 1
    scaled = value / units[index]!.limit
  }
  // 保留一位小数；`12.0` 这种把 `.0` 去掉
  const text = scaled.toFixed(1).replace(/\.0$/, '')
  return `${text}${units[index]!.suffix}`
}

/** 精确数字（千分位）：`3179` → `3,179`；拿不到值时返回 `null` */
export const exactNumberText = (value: unknown): string | null => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return value.toLocaleString('en-US')
}

/**
 * token 字段 → 显示文本：数字走 {@link compactNumber}，缺失显示 `—`。
 *
 * `null` 与 `0` 是两件事（provider 没上报 vs 真的是 0），所以缺失**不能**显示 0。
 */
export const tokenText = (value: unknown): string => compactNumber(value) ?? '—'

/** 时长：`1234` → `1.2s`；`820` → `820ms`；缺失 → `—` */
export const durationText = (value: unknown): string => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return value >= 1000 ? `${(value / 1000).toFixed(1).replace(/\.0$/, '')}s` : `${value}ms`
}

/**
 * **缓存命中率**：命中 token ÷ 输入 token（`2944 / 4520` → `65.1…`）。
 *
 * 口径（为什么分母是输入）：各家（DeepSeek 实测）的 `inputTokens` **本身包含命中数**
 * （第 2 轮输入 5,991、命中 4,352、未命中 1,639），所以"命中 / 输入"才是命中率，
 * 不需要再算一个"计价输入"。用比例而不是绝对值，是因为这一列的用处是判断
 * "提示词前缀有没有被复用"——绝对值还得拿输入去除，比例一眼可读。
 *
 * 返回**未取整**的比例：渲染层做数字动画时要从小数滚到小数（`Math.round` 放在显示层）。
 * 拿不到命中数 / 输入为 0 / 非数字 → `null`（调用方整段不显示，**不编造 0%**）。
 */
export const cacheHitPercentValue = (usage: Record<string, unknown> | null): number | null => {
  if (!usage) return null
  const hit = usage.cacheReadTokens
  const input = usage.inputTokens
  if (typeof hit !== 'number' || typeof input !== 'number') return null
  if (!Number.isFinite(hit) || !Number.isFinite(input) || input <= 0) return null
  return (hit / input) * 100
}

/** 缓存命中率的**显示文本**（取整百分比）；拿不到 → `null` */
export const cacheHitPercentText = (usage: Record<string, unknown> | null): string | null => {
  const value = cacheHitPercentValue(usage)
  return value === null ? null : `${Math.round(value)}%`
}

/**
 * 用量胶囊的一段：纯文本，或一个**要滚动的数字**（渲染层据此做数字动画）。
 *
 * 为什么分段而不是直接拼一个字符串：右下角是"跑一步跳一次"的实时值，数字直接换很生硬；
 * 分段后每个数字各自补间，而**文案口径仍只有 `usageSummarySegments` 这一处**
 * （`usageSummaryText` 由它拼出来），两种用法不会漂移。
 */
export type UsageSegment =
  | { kind: 'text'; text: string }
  | { kind: 'number'; value: number; format: (value: number) => string }

/** 一个 token 数字段：有数字才滚动；缺失就是文本 `—`（provider 没上报 ≠ 0） */
const tokenSegment = (value: unknown): UsageSegment =>
  typeof value === 'number' && Number.isFinite(value)
    ? { kind: 'number', value, format: tokenText }
    : { kind: 'text', text: tokenText(value) }

/**
 * **会话合计 token**：优先 `totalTokens`，缺失时回落到 `输入 + 输出`。
 *
 * 为什么要回落：provider 偶尔只报输入 / 输出、不报 top-level 合计；胶囊上没有数字
 * 比"少一项明细"更让人怀疑统计坏了。两者都拿不到 → `null`（显示 `—`，**不编造 0**）。
 */
export const totalTokensOf = (usage: Record<string, unknown> | null): number | null => {
  if (!usage) return null
  const total = usage.totalTokens
  if (typeof total === 'number' && Number.isFinite(total)) return total
  const input = usage.inputTokens
  const output = usage.outputTokens
  if (typeof input !== 'number' || typeof output !== 'number') return null
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null
  return input + output
}

/**
 * **未缓存输入** = 输入 − 缓存读取（`inputTokens` 本身**含**命中数，见 {@link cacheHitPercentValue}）。
 *
 * 缺字段 / 相减为负（provider 自相矛盾）→ `null`：这一行不出现，不显示一个负数去误导对账。
 */
export const uncachedInputTokens = (usage: Record<string, unknown> | null): number | null => {
  if (!usage) return null
  const input = usage.inputTokens
  const hit = usage.cacheReadTokens
  if (typeof input !== 'number' || typeof hit !== 'number') return null
  if (!Number.isFinite(input) || !Number.isFinite(hit)) return null
  const uncached = input - hit
  return uncached >= 0 ? uncached : null
}

/**
 * 输入框右下角**胶囊**的分段：`10.5m tok · 缓存命中 99%`（点击这颗胶囊弹出明细气泡）。
 *
 * 两条口径（与 `usageSummaryText` 完全一致，改一处就两处一起变）：
 * - **点分隔**：`·` 分开"合计"与"命中率"，一眼能看出是两个数；
 * - **缺失的项整段消失**（provider 没上报就不是 0）：没有命中率时只剩 `10.5m tok`；
 *   连合计都没有就显示 `— tok`（行的存在本身表示"这轮有账"，只是缺数）。
 *
 * @param usage - 会话累计用量（实时或收尾，两者同形）。
 * @returns 分段数组；没有用量返回 `null`（调用方整行不渲染）。
 */
export const usageSummarySegments = (
  usage: Record<string, unknown> | null,
): UsageSegment[] | null => {
  if (!usage) return null
  const total = totalTokensOf(usage)
  const hitPercent = cacheHitPercentValue(usage)
  const segments: UsageSegment[] = []
  if (total === null) segments.push({ kind: 'text', text: '— tok' })
  else segments.push(tokenSegment(total), { kind: 'text', text: ' tok' })
  if (hitPercent !== null) {
    segments.push({ kind: 'text', text: ' · 缓存命中 ' })
    segments.push({ kind: 'number', value: hitPercent, format: (value) => `${Math.round(value)}%` })
  }
  return segments
}

/**
 * 胶囊的纯文本：`10.5m tok · 缓存命中 99%`（由分段拼成）。
 *
 * 分工：**文案的拼装口径在 `usageSummarySegments`**（渲染层也用它做数字动画）；
 * 本函数只负责把分段接成一串，供测试与"不需要动画"的场合使用。
 */
export const usageSummaryText = (usage: Record<string, unknown> | null): string | null => {
  const segments = usageSummarySegments(usage)
  if (!segments) return null
  return segments
    .map((segment) => (segment.kind === 'text' ? segment.text : segment.format(segment.value)))
    .join('')
}

/**
 * 气泡里的一行明细：左边标签、右边**紧凑值**（`271.9K tok`），悬停用 `exact` 看精确值。
 *
 * 2026-12-04 用户口径「数字可读性」：`271,872` 这种 6 位数在 320px 的气泡里要占掉半行，
 * 而这一行要回答的是"量级多少、占比合理吗"，不是逐位对账 —— 对账时悬停即可。
 */
/**
 * 气泡表头的**合计**：紧凑值 + 精确值（悬停看精确，移动端看紧凑就够）。
 * 口径同 `totalTokensOf`（缺 top-level 合计时回落到输入 + 输出）。
 */
export const usageTotalText = (
  usage: Record<string, unknown> | null,
): { value: string; exact: string } | null => {
  const total = totalTokensOf(usage)
  if (total === null) return null
  return { value: `${tokenText(total)} tok`, exact: `${exactNumberText(total)} tok` }
}

export interface UsageRow {
  key: string
  label: string
  value: string
  /** 精确值（千分位）：`<dd title>` 用它，移动端没有悬停就靠它兜底 */
  exact: string
}

/**
 * 气泡里的**累计明细**（2026-12-03 用户给的形态）：
 * `缓存命中 %` / `未缓存输入` / `缓存读取` / `输出`，值一律是**精确值**（千分位）。
 *
 * 为什么行内只给缩写、这里给精确值：胶囊要短（一眼看量级与命中率），
 * 气泡是对账用的（`10,361,216` 这种数得能逐位看）。
 * **缺数据的行不出现**：没上报命中就没有"缓存命中 / 未缓存输入"两行，不编造 0。
 */
export const usageBreakdownRows = (usage: Record<string, unknown> | null): UsageRow[] => {
  if (!usage) return []
  const rows: UsageRow[] = []
  const hitPercent = cacheHitPercentText(usage)
  if (hitPercent !== null)
    rows.push({ key: 'cache-hit', label: '缓存命中', value: hitPercent, exact: hitPercent })
  const uncached = uncachedInputTokens(usage)
  if (exactNumberText(uncached) !== null)
    rows.push({
      key: 'uncached-input',
      label: '未缓存输入',
      value: `${tokenText(uncached)} tok`,
      exact: `${exactNumberText(uncached)} tok`,
    })
  const cacheRead = usage.cacheReadTokens
  if (exactNumberText(cacheRead) !== null)
    rows.push({
      key: 'cache-read',
      label: '缓存读取',
      value: `${tokenText(cacheRead)} tok`,
      exact: `${exactNumberText(cacheRead)} tok`,
    })
  // 缓存写入：只有真正上报了才出现（0 也保留 —— "写了但为 0"与"没这个字段"意义不同）
  if (typeof usage.cacheWriteTokens === 'number')
    rows.push({
      key: 'cache-write',
      label: '缓存写入',
      value: `${tokenText(usage.cacheWriteTokens)} tok`,
      exact: `${exactNumberText(usage.cacheWriteTokens)} tok`,
    })
  const output = usage.outputTokens
  if (exactNumberText(output) !== null)
    rows.push({
      key: 'output',
      label: '输出',
      value: `${tokenText(output)} tok`,
      exact: `${exactNumberText(output)} tok`,
    })
  return rows
}

/**
 * **均速**（token / 秒）：`253 tok/s`。
 *
 * 口径是"累计 token ÷ 累计耗时"，所以它是**整段会话的平均值**，不是瞬时速度 ——
 * 瞬时速度需要每步的时间戳，而我们在轮内只拿到耗时总和。标签写「均速」而不是「速度」，
 * 避免把它当成"现在的生成速度"。
 *
 * 缺数据（没耗时 / 耗时为 0）时返回 null，气泡与概览行都不出现这一段，不编造数字。
 */
export const usageSpeedText = (usage: Record<string, unknown> | null): string | null => {
  const total = totalTokensOf(usage)
  const durationMs = typeof usage?.durationMs === 'number' ? usage.durationMs : null
  if (total === null || durationMs === null || durationMs <= 0) return null
  const perSecond = total / (durationMs / 1000)
  if (!Number.isFinite(perSecond) || perSecond <= 0) return null
  return `${compactNumber(Math.round(perSecond * 10) / 10) ?? Math.round(perSecond)} tok/s`
}

/**
 * 气泡底部的**轮次概览**：`3 轮 · 12 步 · 累计耗时 1.2s`（缺的项不出现）。
 *
 * 为什么把"轮 / 步"从胶囊挪进气泡：胶囊只留"一共多少 token、命中率多少"两个数；
 * 轮 / 步是排查用的上下文（"这轮为什么贵"往往先看步数），放进明细更合适。
 */
export const usageTurnLine = (usage: Record<string, unknown> | null, turn: number): string => {
  const steps = typeof usage?.stepCount === 'number' ? usage.stepCount : 0
  const segments = [`${turn} 轮`, `${steps} 步`]
  if (typeof usage?.durationMs === 'number' && Number.isFinite(usage.durationMs)) {
    segments.push(`累计耗时 ${durationText(usage.durationMs)}`)
  }
  return segments.join(' · ')
}

/**
 * 统计的**明细段**（精确值，千分位，不含"轮 / 步"前缀）：
 * `输入 1,650 · 输出 218 · 合计 1,868 · 缓存命中 65%（2,944）· 推理 120 · 耗时 1.2s`。
 *
 * 为什么单拆：累计明细（气泡四行）与本轮那一行共用同一套字段口径，各写一份必然漂移。
 */
export const usageDetailSegments = (
  usage: Record<string, unknown>,
  mode: 'compact' | 'exact' = 'exact',
): string[] => {
  const num = (value: unknown): string => {
    const exact = exactNumberText(value) ?? '—'
    return mode === 'exact' ? exact : (compactNumber(value) ?? exact)
  }
  const hitPercent = cacheHitPercentText(usage)
  // 「合计」不列：输入 + 输出就是它，同一行里写两遍只是噪音（2026-12-04 用户口径）
  const segments: Array<string | null> = [
    `输入 ${num(usage.inputTokens)}`,
    `输出 ${num(usage.outputTokens)}`,
    hitPercent ? `缓存命中 ${hitPercent}（${num(usage.cacheReadTokens)}）` : null,
    typeof usage.reasoningTokens === 'number' ? `推理 ${num(usage.reasoningTokens)}` : null,
    `耗时 ${durationText(usage.durationMs)}`,
  ]
  // 先 trim 再过滤：拼装类代码最容易出"看不见的尾随空格"，那种问题光看测试期望值几乎发现不了
  // （这一处就为此多花了几轮），用机制兜住，别靠人眼。
  return segments
    .filter((segment): segment is string => Boolean(segment?.trim()))
    .map((segment) => segment.trim())
}

/**
 * 气泡底部的**本轮明细**：`本轮：输入 1,650 · 输出 218 · …`。
 *
 * 为什么要给本轮：胶囊改成"会话累计"之后，"这一轮花了多少"只剩这里能看 ——
 * 排查"某一轮为什么贵"（比如调了 18 次工具）时它是唯一入口。
 *
 * @param current - 本轮用量；拿不到（第一步还没跑完 / 没上报）→ `null`，这一行不出现。
 */
export const usageCurrentLine = (current: Record<string, unknown> | null): string | null => {
  if (!current) return null
  const detail = usageDetailSegments(current, 'compact').join(' · ')
  return detail ? `本轮：${detail}` : null
}

/** 本轮明细的**精确版**（悬停用）：`本轮：输入 34,040 · 输出 917 · …` */
export const usageCurrentLineExact = (current: Record<string, unknown> | null): string | null => {
  if (!current) return null
  const detail = usageDetailSegments(current, 'exact').join(' · ')
  return detail ? `本轮：${detail}` : null
}

/**
 * **相对时间**：`刚刚` / `N 秒前` / `N 分钟前` / `N 小时前` / `N 天前`（超过一周回落到日期）。
 *
 * 为什么会话列表要相对时间：列表是"最近聊过什么"的入口，用户扫的是**新旧**而不是具体时刻 ——
 * `17:23` 得先在脑子里算"现在几点"，`3 分钟前` 一眼就知道该点哪个。
 * 超过一周之后相对值反而失真（"9 天前"不如 `9月22日` 有用），所以设了回落阈值。
 *
 * 三条口径：
 * - **`now` 可注入**：纯函数，测试不用冻结时钟；
 * - **未来时间**（时钟漂移 / 服务端与浏览器不同步）按 `刚刚` 处理，不显示"负 3 分钟前"；
 * - 认不出 / 缺失 → `null`，由调用方决定显示什么（**不编造时间**）。
 */
export const relativeTimeText = (
  value: string | Date | null | undefined,
  now: number = Date.now(),
): string | null => {
  if (value === null || value === undefined) return null
  const time = value instanceof Date ? value.getTime() : Date.parse(value)
  if (!Number.isFinite(time)) return null

  const diffMs = now - time
  if (diffMs < 60_000) return '刚刚'

  const minutes = Math.floor(diffMs / 60_000)
  if (minutes < 60) return `${minutes} 分钟前`

  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`

  const days = Math.floor(hours / 24)
  if (days < 7) return `${days} 天前`

  // 超过一周：给日期（同年省略年份，跨年才带上，避免每个列表项都拖一串数字）
  const date = new Date(time)
  const sameYear = date.getFullYear() === new Date(now).getFullYear()
  return sameYear
    ? `${date.getMonth() + 1}月${date.getDate()}日`
    : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
}

/** 一次失败的对话请求（`onError` 能拿到的、对用户有意义的部分） */
export interface ChatErrorInfo {
  /** 业务错误码（3306 会话忙 / 3310 超时…）；不是业务错误时为 undefined */
  code?: number
  /** 给人看的一句话（服务端信封里的 message；拿不到就退回原始文本） */
  message: string
}

/**
 * 把 `useChat` 抛出的错误整理成"用户看得懂的一句话"。
 *
 * 为什么需要：服务端错误是 JSON 信封（`{"code":3306,"message":"…","requestId":"…"}`），
 * AI SDK 会把**整段 JSON** 当 `Error.message` 抛出来 —— 界面上就是截图里那串大括号。
 * 真正有用的是 `message` 字段；`code` 留给调用方做特殊处理（例如 3306 提示"上一轮还在跑"）。
 *
 * 解析失败（网络错误 / 网关返回 HTML / 空响应）**原样返回**，不吞掉线索：
 * 排障时"原始文本"往往比一句笼统的"请求失败"更有用。
 */
export const parseChatError = (error: unknown): ChatErrorInfo => {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const text = raw.trim()
  if (!text) return { message: '请求失败（服务端没有返回原因）' }

  const tryParse = (value: string): ChatErrorInfo | null => {
    try {
      const parsed = JSON.parse(value) as { code?: unknown; message?: unknown }
      if (!parsed || typeof parsed !== 'object') return null
      const code = typeof parsed.code === 'number' ? parsed.code : Number(parsed.code)
      const message = typeof parsed.message === 'string' ? parsed.message.trim() : ''
      if (!Number.isFinite(code) && !message) return null
      return {
        ...(Number.isFinite(code) ? { code } : {}),
        message: message || text,
      }
    } catch {
      return null
    }
  }

  // ① 整个响应体就是 JSON（服务端异常过滤器就是这么回的）
  const direct = tryParse(text)
  if (direct) return direct

  // ② 网关 / 代理有时会包一层前缀（`HTTP 409: {...}`）：取第一对花括号再试一次
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    const embedded = tryParse(text.slice(start, end + 1))
    if (embedded) return embedded
  }

  return { message: text }
}
