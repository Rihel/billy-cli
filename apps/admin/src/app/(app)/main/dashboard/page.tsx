'use client'

import { useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useServerClient } from '@/lib/server-client'
import { useQuery } from '@tanstack/react-query'
import { Button, cn, PageToolbar } from '@repo/ui'
import { compactCount, formatDurationMs } from '@repo/shared'
import type { AgentUsageBucketModel } from '@repo/shared'
import { formatFileSize } from '@repo/shared/browser'
import {
  BellRingIcon,
  BotIcon,
  CircleCheckIcon,
  FolderOpenIcon,
  HardDriveIcon,
  CoinsIcon,
  MessagesSquareIcon,
  ScrollTextIcon,
  TimerIcon,
  UsersIcon,
} from 'lucide-react'
import { AnimatedNumber } from '@/components/animated-number'
import { DistributionPie, UsageBarChart } from '@/components/monitor-charts'

/**
 * 统计块：大数字 + 可选图标色片。
 * 图标色调只用来分组（品牌色 / 警示色 / 信息色），数字本身保持前景色，避免满屏彩色数字。
 */
function StatBlock({
  label,
  value,
  hint,
  format,
  icon,
  tone = 'brand',
}: {
  label: string
  value: string | number | null
  hint?: string
  format?: (value: number) => string
  icon?: ReactNode
  tone?: 'brand' | 'warning' | 'info' | 'success' | 'destructive'
}) {
  const toneClass =
    tone === 'destructive'
      ? 'bg-destructive/12 text-destructive'
      : tone === 'warning'
        ? 'bg-warning/12 text-warning'
        : tone === 'info'
          ? 'bg-info/12 text-info'
          : tone === 'success'
            ? 'bg-success/12 text-success'
            : 'bg-brand/10 text-brand'
  // 平涂淡色（不用渐变：大面积渐变在浅底上会显脏）
  const washClass =
    tone === 'destructive'
      ? 'bg-destructive/[0.06]'
      : tone === 'warning'
        ? 'bg-warning/[0.07]'
        : tone === 'info'
          ? 'bg-info/[0.06]'
          : tone === 'success'
            ? 'bg-success/[0.06]'
            : 'bg-brand/[0.06]'

  return (
    <div className={cn('rounded-xl px-4 py-3.5 transition-colors dark:bg-surface-2', washClass)}>
      <div className="flex items-center gap-2">
        {icon ? (
          <span className={cn('grid size-6 shrink-0 place-items-center rounded-md', toneClass)}>
            {icon}
          </span>
        ) : null}
        <span className="truncate text-xs text-muted-foreground">{label}</span>
      </div>
      <div className="mt-2.5 font-heading text-2xl font-medium tracking-tight tabular-nums sm:text-3xl">
        {typeof value === 'number' ? (
          <AnimatedNumber value={value} format={format ?? ((next) => String(Math.round(next)))} />
        ) : (
          (value ?? '-')
        )}
      </div>
      {hint ? <div className="mt-1 text-[11px] text-muted-foreground/80">{hint}</div> : null}
    </div>
  )
}

/** 规模数字：辅助层级 —— 标签 + 数字排成一行，不占视觉重心 */
function CompactStat({
  label,
  value,
  icon,
}: {
  label: string
  value: number | string | null
  icon?: ReactNode
}) {
  return (
    <span className="inline-flex items-center gap-2">
      {icon ? <span className="text-muted-foreground">{icon}</span> : null}
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="font-mono text-sm tabular-nums text-foreground/80">{value ?? '-'}</span>
    </span>
  )
}

/** 用量数字：与列表页同一套数量级缩写（shared 的 compactCount），不各写一份 */
const compactNumber = (value: number): string => compactCount(value)

/** 耗时：shared 的 formatDurationMs（ms / s / m / h 四档，和网关用量页同一口径） */
const durationText = (ms: number): string => formatDurationMs(ms)

const dateLabel = (date: string): string => date.slice(5)

/** 按模型 / agent 的占比：环图看分布，横条看明细 */
function UsageBreakdown({
  title,
  items,
  totalTokens,
}: {
  title: string
  items: AgentUsageBucketModel[]
  totalTokens: number
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {title}
        </h3>
        <span className="text-[11px] text-muted-foreground/70">tokens / 轮数</span>
      </div>
      {items.length === 0 ? (
        <p className="text-xs text-muted-foreground">暂无数据</p>
      ) : (
        <div className="grid grid-cols-[104px_1fr] items-center gap-3">
          <div className="h-24">
            <DistributionPie
              data={items.map((item) => ({ name: item.key, value: item.totalTokens }))}
            />
          </div>
          <div className="space-y-2">
            {items.map((item) => {
              const ratio = totalTokens > 0 ? (item.totalTokens / totalTokens) * 100 : 0
              return (
                <div key={item.key} className="space-y-1">
                  <div className="flex items-baseline justify-between gap-3 text-xs">
                    <span className="truncate font-mono text-foreground/80" title={item.key}>
                      {item.key}
                    </span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                      {compactNumber(item.totalTokens)} / {item.runs}
                    </span>
                  </div>
                  <div className="h-1 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-brand/70"
                      style={{ width: `${Math.max(1, Math.min(100, ratio))}%` }}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

export default function DashboardPage() {
  const client = useServerClient()
  const [usageDays, setUsageDays] = useState<7 | 30>(7)

  // 全部静默失败（retry 0）：任一模块不可用时统计卡显示 -，不影响整体
  const health = useQuery({
    queryKey: ['dashboard', 'health'],
    queryFn: () => client.monitor.health(),
    retry: 0,
  })
  const users = useQuery({
    queryKey: ['dashboard', 'users'],
    queryFn: () =>
      client.user.pageQuery({
        page: 1,
        size: 1,
        orderBy: 'createdAt',
        order: 'desc',
      }),
    retry: 0,
  })
  const rules = useQuery({
    queryKey: ['dashboard', 'rules'],
    queryFn: () => client.monitor.rule.list({}),
    retry: 0,
  })
  const logs = useQuery({
    queryKey: ['dashboard', 'logs'],
    queryFn: () =>
      client.monitor.log.pageQuery({
        page: 1,
        size: 1,
        orderBy: 'createdAt',
        order: 'desc',
      }),
    retry: 0,
  })
  const openAlerts = useQuery({
    queryKey: ['dashboard', 'open-alerts'],
    queryFn: () =>
      client.monitor.alert.pageQuery({
        page: 1,
        size: 1,
        status: 'firing',
        orderBy: 'lastFiredAt',
        order: 'desc',
      }),
    retry: 0,
  })
  const usage = useQuery({
    queryKey: ['dashboard', 'ai-usage', usageDays],
    queryFn: () => client.agent.usageSummary({ days: usageDays }),
    retry: 0,
  })
  const files = useQuery({
    queryKey: ['dashboard', 'file-stats'],
    queryFn: () => client.agent.file.adminStats({}),
    retry: 0,
  })

  const healthOk = health.data?.status === 'ok'
  const totals = usage.data?.totals
  const daily = usage.data?.daily ?? []
  const successRate =
    totals && totals.runs > 0 ? Math.round((totals.succeeded / totals.runs) * 100) : null

  return (
    <div className="flex h-full flex-col gap-5 overflow-auto p-4 sm:py-6">
      <PageToolbar title="控制台" description="Billy Cli 管理后台，系统运行总览" />

      {/* 主内容：系统现在怎么样（健康 + 未恢复告警） */}
      <section className="shrink-0 rounded-2xl bg-surface-1 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-heading text-base font-medium tracking-tight">运行状态</h2>
          <span
            className={cn(
              'inline-flex items-center gap-2 rounded-full px-2.5 py-1 text-xs font-medium',
              health.isSuccess && healthOk
                ? 'bg-success/10 text-success'
                : health.isSuccess
                  ? 'bg-warning/12 text-warning'
                  : 'bg-muted text-muted-foreground',
            )}
          >
            <span
              className={cn(
                'size-1.5 rounded-full',
                health.isSuccess && healthOk
                  ? 'bg-success'
                  : health.isSuccess
                    ? 'bg-warning'
                    : 'bg-muted-foreground',
              )}
            />
            {health.isSuccess ? (healthOk ? '服务正常' : '服务降级') : '检测中'}
          </span>
        </div>

        <div className="mt-5 grid gap-6 sm:grid-cols-[1.7fr_1fr]">
          {/* 左：依赖健康 */}
          <div>
            <div className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
              依赖健康
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-x-7 gap-y-2.5">
              {Object.entries(health.data?.checks ?? {}).map(([name, state]) => (
                <span key={name} className="inline-flex items-center gap-2 text-sm">
                  <span
                    className={cn(
                      'size-1.5 rounded-full',
                      state === 'ok' ? 'bg-success' : 'bg-destructive',
                    )}
                  />
                  <span className="font-mono text-xs text-foreground/80">{name}</span>
                  <span className="text-xs text-muted-foreground">
                    {state === 'ok' ? 'ok' : 'down'}
                  </span>
                </span>
              ))}
              <span className="inline-flex items-center gap-2 text-sm">
                <span className="size-1.5 rounded-full bg-success" />
                <span className="font-mono text-xs text-foreground/80">uptime</span>
                <span className="text-xs text-muted-foreground">
                  {health.data?.uptimeSeconds != null
                    ? `${Math.round(health.data.uptimeSeconds)}s`
                    : '-'}
                </span>
              </span>
            </div>
          </div>

          {/* 右：未恢复告警（需要处理的事） */}
          <div className="rounded-xl bg-surface-2 px-4 py-3">
            <div className="flex items-center justify-between text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
              未恢复告警
              <Link
                href="/main/monitor/logs"
                className="text-[11px] font-normal normal-case tracking-normal underline-offset-4 hover:text-foreground hover:underline"
              >
                查看记录 →
              </Link>
            </div>
            <div className="mt-2 flex items-baseline gap-2">
              <span
                className={cn(
                  'font-heading text-3xl font-medium tabular-nums tracking-tight',
                  (openAlerts.data?.total ?? 0) > 0 ? 'text-destructive' : 'text-foreground',
                )}
              >
                {openAlerts.data?.total ?? '-'}
              </span>
              <span className="text-xs text-muted-foreground">
                {(openAlerts.data?.total ?? 0) > 0 ? '条告警待处理' : '暂时没有未恢复告警'}
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* AI 用量：token / 轮数 / 成功率 / 首字延迟 + 按天柱状 + 模型与 agent 占比 */}
      <section className="shrink-0 rounded-2xl bg-surface-1 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-heading text-base font-medium tracking-tight">AI 用量</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              只统计根运行（子 agent 的消耗已并入父运行，不重复计费）
            </p>
          </div>
          <div className="flex items-center gap-3">
            <div className="inline-flex rounded-md bg-surface-2 p-0.5">
              {([7, 30] as const).map((days) => (
                <Button
                  key={days}
                  size="xs"
                  variant={usageDays === days ? 'default' : 'ghost'}
                  className={cn('rounded px-2.5', usageDays !== days && 'text-muted-foreground')}
                  onClick={() => setUsageDays(days)}
                >
                  {days} 天
                </Button>
              ))}
            </div>
            <Link
              href="/main/ai/usage"
              className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              查看明细 →
            </Link>
          </div>
        </div>

        {usage.isLoading ? (
          <p className="mt-4 text-xs text-muted-foreground">正在汇总用量…</p>
        ) : usage.isError || !totals ? (
          <p className="mt-4 text-xs text-muted-foreground">
            AI 用量暂时取不到（模型未配置或服务不可用）
          </p>
        ) : totals.runs === 0 ? (
          <p className="mt-4 text-xs text-muted-foreground">
            近 {usageDays} 天还没有 AI 对话记录。
          </p>
        ) : (
          <>
            <div className="mt-4 grid grid-cols-2 gap-x-8 gap-y-6 sm:grid-cols-4">
              <StatBlock
                label={`近 ${usageDays} 天对话`}
                value={totals.runs}
                hint={`${totals.steps} 步模型调用`}
                icon={<MessagesSquareIcon className="size-4" />}
              />
              <StatBlock
                label={`近 ${usageDays} 天 tokens`}
                value={totals.totalTokens}
                format={compactNumber}
                hint={`入 ${compactNumber(totals.inputTokens)} / 出 ${compactNumber(totals.outputTokens)}`}
                icon={<CoinsIcon className="size-4" />}
              />
              <StatBlock
                label="成功率"
                value={successRate}
                format={(next) => `${Math.round(next)}%`}
                hint={`成功 ${totals.succeeded} · 失败 ${totals.failed}`}
                // 只有"状态类"数字才用语义色：≥99% 绿、≥90% 琥珀、其余红
                tone={
                  successRate === null
                    ? 'brand'
                    : successRate >= 99
                      ? 'success'
                      : successRate >= 90
                        ? 'warning'
                        : 'destructive'
                }
                icon={<CircleCheckIcon className="size-4" />}
              />
              <StatBlock
                label="平均首字延迟"
                value={totals.avgFirstTokenMs || null}
                format={durationText}
                hint={`平均耗时 ${durationText(totals.avgDurationMs)}`}
                icon={<TimerIcon className="size-4" />}
              />
            </div>

            <div className="mt-5 h-44">
              <UsageBarChart
                data={daily.map((day) => ({ label: dateLabel(day.date), value: day.totalTokens }))}
              />
            </div>

            <div className="mt-5 grid gap-6 pt-4 sm:grid-cols-2">
              <UsageBreakdown
                title="按模型"
                items={usage.data?.byModel ?? []}
                totalTokens={totals.totalTokens}
              />
              <UsageBreakdown
                title="按 Agent"
                items={usage.data?.byAgent ?? []}
                totalTokens={totals.totalTokens}
              />
            </div>
          </>
        )}
      </section>

      {/* 文件用量：对象存储占用与来源拆分 */}
      <section className="shrink-0 rounded-2xl bg-surface-1 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-heading text-base font-medium tracking-tight">文件用量</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              全部会话文件的对象存储占用；会话文件与工作区临时文件分开，这里只算会话文件
            </p>
          </div>
          <Link
            href="/main/ai/files"
            className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            查看全部文件 →
          </Link>
        </div>

        {files.isLoading ? (
          <p className="mt-4 text-xs text-muted-foreground">正在统计文件用量…</p>
        ) : files.isError || !files.data ? (
          <p className="mt-4 text-xs text-muted-foreground">文件用量暂时取不到</p>
        ) : (
          <div className="mt-4 grid grid-cols-2 gap-x-8 gap-y-6 sm:grid-cols-4">
            <StatBlock
              label="文件总数"
              value={files.data.count}
              hint={`涉及 ${files.data.conversationCount} 个会话`}
              icon={<FolderOpenIcon className="size-4" />}
            />
            <StatBlock
              label="总占用"
              value={files.data.bytes}
              format={formatFileSize}
              hint="对象存储占用"
              icon={<HardDriveIcon className="size-4" />}
            />
            <StatBlock
              label="用户上传"
              value={files.data.userCount}
              hint={formatFileSize(files.data.userBytes)}
              icon={<UsersIcon className="size-4" />}
            />
            <StatBlock
              label="AI 生成"
              value={files.data.aiCount}
              hint={formatFileSize(files.data.aiBytes)}
              icon={<BotIcon className="size-4" />}
            />
          </div>
        )}
      </section>

      {/* 辅助：数据规模（不是判断依据，收成一行小数字） */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-9 gap-y-3 rounded-2xl bg-surface-1 px-5 py-3.5">
        <span className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
          规模
        </span>
        <CompactStat
          label="用户"
          value={users.data?.total ?? null}
          icon={<UsersIcon className="size-3.5" />}
        />
        <CompactStat
          label="告警规则"
          value={rules.data?.length ?? null}
          icon={<BellRingIcon className="size-3.5" />}
        />
        <CompactStat
          label="告警记录"
          value={logs.data?.total ?? null}
          icon={<ScrollTextIcon className="size-3.5" />}
        />
      </div>
    </div>
  )
}
