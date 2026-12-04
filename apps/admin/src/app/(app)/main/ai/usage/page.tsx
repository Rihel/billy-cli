'use client'

import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  DataTable,
  DateRangePicker,
  DisplayValue,
  RefreshButton,
  Tag,
} from '@repo/ui'
import type { DataTableColumnDef, DateRangeValue } from '@repo/ui'
import { compactCount, formatDurationMs } from '@repo/shared'
import type {
  GatewayUsageItemModel,
  GatewayUsageListDto,
  GatewayUsageReconcileItemModel,
  GatewayUsageStatus,
} from '@repo/shared'
import { useServerClient } from '@/lib/server-client'

const PAGE_SIZE = 20

const todayKey = (): string => new Date().toISOString().slice(0, 10)
const shift = (date: string, days: number): string => {
  const value = new Date(`${date}T00:00:00.000Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}

const defaultRange = (): DateRangeValue => {
  const to = todayKey()
  return { from: shift(to, -6), to }
}

const formatCost = (micros: number): string => `¥${(micros / 1_000_000).toFixed(4)}`
/**
 * token 数：万级大数用数量级缩写（`39.4M`），精确值放 `title`。
 * 一列 8 位数字既占宽又没法一眼比大小，而 token 的比较只需要量级。
 */
const formatTokens = (value: number | null): string => compactCount(value)
const formatMs = (value: number | null): string => formatDurationMs(value)

/** 状态 → 语义色（Tag 的预设名）：成功绿 / 失败红 / 中止琥珀 / 拒绝中性 */
const STATUS_COLOR: Record<GatewayUsageStatus, string> = {
  success: 'success',
  error: 'error',
  aborted: 'warning',
  rejected: 'default',
}

const STATUS_LABEL: Record<GatewayUsageStatus, string> = {
  success: '成功',
  error: '失败',
  aborted: '中止',
  rejected: '拒绝',
}

const columns = (): DataTableColumnDef<GatewayUsageItemModel>[] => [
  {
    id: 'createdAt',
    header: '时间',
    cell: ({ row }) => <DisplayValue type="date" value={row.original.createdAt} />,
  },
  {
    id: 'status',
    header: '状态',
    // 语义色 + 文案成对出现（设计语言 §2.5）。原先 success 用 `Badge variant="default"`
    // = 近黑（主按钮色），在一张表里看着像按钮，不是"状态"。
    cell: ({ row }) => (
      <Tag color={STATUS_COLOR[row.original.status]}>
        {STATUS_LABEL[row.original.status]}
        {row.original.httpStatus ? ` ${row.original.httpStatus}` : ''}
      </Tag>
    ),
  },
  {
    id: 'model',
    header: '供应商 / 模型',
    // 「供应商名 / 模型名」一行说清是谁（2026-12-03 口径）；模型标识不上屏，只留完整值给悬停
    cell: ({ row }) => {
      const provider = row.original.providerName ?? '未知供应商'
      const model = row.original.modelName ?? row.original.modelKey ?? '—'
      return (
        <span
          className="flex min-w-0 items-baseline gap-1 text-sm"
          title={row.original.modelKey ?? undefined}
        >
          <span className="truncate text-muted-foreground" title={provider}>
            {provider}
          </span>
          <span className="text-muted-foreground/50">/</span>
          <span className="truncate" title={model}>
            {model}
          </span>
        </span>
      )
    },
  },
  {
    id: 'conversation',
    header: '会话',
    // 页面不显示主键 id（2026-12-03 口径）：改为会话标题，非 run 调用标「直接调用」。
    // 标题由后台按 conversationId 批量回表 join（见 gateway-usage.service）。
    cell: ({ row }) =>
      row.original.runId ? (
        <span
          className="line-clamp-1 max-w-[220px] text-xs"
          title={row.original.conversationTitle ?? undefined}
        >
          {row.original.conversationTitle || '未命名会话'}
        </span>
      ) : (
        <span className="text-xs text-muted-foreground">直接调用</span>
      ),
  },
  {
    id: 'tokens',
    header: 'Token（入/出/总）',
    cell: ({ row }) => (
      <span className="font-mono text-xs">
        {formatTokens(row.original.inputTokens)} / {formatTokens(row.original.outputTokens)} /{' '}
        {formatTokens(row.original.totalTokens)}
      </span>
    ),
  },
  {
    id: 'cost',
    header: '成本',
    cell: ({ row }) =>
      row.original.costMicros === null ? (
        <span className="text-muted-foreground">—</span>
      ) : (
        <span className="font-mono text-xs">{formatCost(row.original.costMicros)}</span>
      ),
  },
  {
    id: 'latency',
    header: 'TTFT / 耗时',
    cell: ({ row }) => (
      <span className="font-mono text-xs">
        {formatMs(row.original.ttftMs)} / {formatMs(row.original.durationMs)}
      </span>
    ),
  },
  {
    id: 'key',
    header: '使用的 key',
    // 模型页配的那把是"兜底"，运行时优先用池里的 key：这一列回答"这次用的哪把"
    cell: ({ row }) =>
      row.original.keyLabel ? (
        <span className="truncate text-xs" title={row.original.keyLabel}>
          {row.original.keyLabel}
        </span>
      ) : (
        <span className="text-xs text-muted-foreground">
          {row.original.keyId ? '已删除的 key' : '供应商密钥'}
        </span>
      ),
  },
  {
    id: 'stream',
    header: '流式',
    cell: ({ row }) => (row.original.stream ? '是' : '否'),
  },
]

const reconcileColumns = (): DataTableColumnDef<GatewayUsageReconcileItemModel>[] => [
  {
    id: 'conversation',
    header: '会话',
    // 对账原本靠 runId 定位；页面不显示主键后改显示会话标题 + 本轮开始时间，
    // runId 仍保留在接口里（诊断用），只是不再上屏。
    cell: ({ row }) => (
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="line-clamp-1 max-w-[220px] text-xs">
          {row.original.conversationTitle || '未命名会话'}
        </span>
        <span className="text-[11px] text-muted-foreground">
          <DisplayValue type="date" value={row.original.runCreatedAt} />
        </span>
      </div>
    ),
  },
  {
    id: 'gateway',
    header: 'gateway 调用 / token',
    cell: ({ row }) =>
      `${row.original.gatewayCalls} / ${formatTokens(row.original.gatewayTotalTokens)}`,
  },
  {
    id: 'run',
    header: 'runs.usage token',
    cell: ({ row }) => formatTokens(row.original.runTotalTokens),
  },
  {
    id: 'delta',
    header: '差异',
    cell: ({ row }) =>
      row.original.delta === null ? (
        <span className="text-muted-foreground">无 run 记录</span>
      ) : (
        <span className={row.original.delta === 0 ? 'text-success' : 'text-warning'}>
          {row.original.delta > 0 ? '+' : ''}
          {row.original.delta}
        </span>
      ),
  },
  {
    id: 'status',
    header: 'run 状态',
    cell: ({ row }) => row.original.runStatus ?? '—',
  },
]

/**
 * 网关用量 / 成本（`/main/ai/usage`，管理员）。
 *
 * 看的是**调用口径**：每次上游尝试一行（含重试 / 失败），与 `runs.usage` 的业务口径
 * 分开呈现；「对账」只找差异，不自动修正。
 */
export default function GatewayUsagePage() {
  const client = useServerClient()
  const [range, setRange] = useState<DateRangeValue>(defaultRange)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(PAGE_SIZE)
  const [status, setStatus] = useState<GatewayUsageStatus | undefined>()
  const [showReconcile, setShowReconcile] = useState(false)

  const filters = useMemo<GatewayUsageListDto>(
    () => ({
      page,
      size: pageSize,
      ...(range.from ? { from: range.from } : {}),
      ...(range.to ? { to: range.to } : {}),
      ...(status ? { status } : {}),
    }),
    [page, pageSize, range.from, range.to, status],
  )

  const summaryQuery = useQuery({
    queryKey: ['gatewayUsage', 'summary', range],
    queryFn: () =>
      client.agent.gatewayUsage.summary({
        ...(range.from ? { from: range.from } : {}),
        ...(range.to ? { to: range.to } : {}),
      }),
  })

  const listQuery = useQuery({
    queryKey: ['gatewayUsage', 'list', filters],
    queryFn: () => client.agent.gatewayUsage.list(filters),
  })

  const reconcileQuery = useQuery({
    queryKey: ['gatewayUsage', 'reconcile', range, showReconcile],
    enabled: showReconcile,
    queryFn: () =>
      client.agent.gatewayUsage.reconcile({
        page: 1,
        size: 20,
        ...(range.from ? { from: range.from } : {}),
        ...(range.to ? { to: range.to } : {}),
        onlyDiff: true,
      }),
  })

  const summary = summaryQuery.data
  const successRate =
    summary && summary.totals.calls > 0
      ? `${Math.round((summary.totals.success / summary.totals.calls) * 100)}%`
      : '—'

  const refresh = (): void => {
    void summaryQuery.refetch()
    void listQuery.refetch()
    if (showReconcile) void reconcileQuery.refetch()
  }

  return (
    <div className="flex h-full w-full flex-col gap-4 overflow-auto p-4 sm:py-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold">网关用量 / 成本</h1>
          <p className="text-sm text-muted-foreground">
            调用口径：每次上游尝试一行（含重试 / 失败）；与业务 run 统计分开。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <DateRangePicker
            value={range}
            onChange={(next) => {
              setRange(next)
              setPage(1)
            }}
          />
          <Button
            variant={showReconcile ? 'secondary' : 'outline'}
            size="sm"
            onClick={() => setShowReconcile((value) => !value)}
          >
            {showReconcile ? '收起对账' : '与 runs.usage 对账'}
          </Button>
          <RefreshButton onClick={refresh} />
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <MetricCard
          title="调用次数"
          value={summary ? summary.totals.calls.toLocaleString() : '—'}
        />
        <MetricCard title="成功率" value={successRate} />
        <MetricCard
          title="总 Token"
          value={summary ? compactCount(summary.totals.totalTokens) : '—'}
          hint={
            summary
              ? `入 ${compactCount(summary.totals.inputTokens)} / 出 ${compactCount(summary.totals.outputTokens)}`
              : undefined
          }
        />
        <MetricCard title="成本" value={summary ? formatCost(summary.totals.costMicros) : '—'} />
        <MetricCard
          title="平均 TTFT / 耗时"
          value={
            summary
              ? `${formatDurationMs(summary.totals.avgTtftMs)} / ${formatDurationMs(summary.totals.avgDurationMs)}`
              : '—'
          }
          hint={summary ? `缺 usage ${summary.totals.usageMissing} 次` : undefined}
        />
      </div>

      {showReconcile ? (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">
              对账：gateway 调用账 vs runs.usage（仅列出有差异的 run，只读）
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="mb-3 flex flex-wrap gap-4 text-sm">
              <span>对比 run：{reconcileQuery.data?.comparedRuns ?? '—'}</span>
              <span>有差异：{reconcileQuery.data?.mismatchRuns ?? '—'}</span>
              <span>孤儿 run：{reconcileQuery.data?.orphanRuns ?? '—'}</span>
            </div>
            <DataTable<GatewayUsageReconcileItemModel>
              columns={reconcileColumns()}
              data={reconcileQuery.data?.items ?? []}
              loading={reconcileQuery.isFetching}
              rowKey="runId"
              page={1}
              pageSize={20}
              total={reconcileQuery.data?.total}
              emptyText="窗口内没有差异"
            />
          </CardContent>
        </Card>
      ) : null}

      <div className="grid gap-3 lg:grid-cols-2">
        <DimensionCard title="按模型" items={summary?.byModel ?? []} />
        <DimensionCard title="按供应商" items={summary?.byProvider ?? []} />
      </div>

      <DataTable<GatewayUsageItemModel>
        title="调用明细"
        description="每次上游尝试一行；失败 / 重试也会保留"
        columns={columns()}
        data={listQuery.data?.items ?? []}
        loading={listQuery.isFetching}
        rowKey="id"
        page={page}
        pageSize={pageSize}
        total={listQuery.data?.total}
        pageSizeOptions={[10, 20, 50, 100]}
        onPageChange={(nextPage, nextSize) => {
          setPage(nextPage)
          setPageSize(nextSize)
        }}
        emptyText="窗口内没有调用记录"
        toolbar={
          <>
            <Button
              size="sm"
              variant={status === undefined ? 'secondary' : 'outline'}
              onClick={() => {
                setStatus(undefined)
                setPage(1)
              }}
            >
              全部
            </Button>
            <Button
              size="sm"
              variant={status === 'success' ? 'secondary' : 'outline'}
              onClick={() => {
                setStatus('success')
                setPage(1)
              }}
            >
              成功
            </Button>
            <Button
              size="sm"
              variant={status === 'error' ? 'secondary' : 'outline'}
              onClick={() => {
                setStatus('error')
                setPage(1)
              }}
            >
              失败
            </Button>
          </>
        }
      />
    </div>
  )
}

const MetricCard = ({
  title,
  value,
  hint,
}: {
  title: string
  value: string
  hint?: string
}): React.JSX.Element => (
  <Card>
    <CardHeader className="pb-1">
      <CardTitle className="text-xs font-normal text-muted-foreground">{title}</CardTitle>
    </CardHeader>
    <CardContent>
      <div className="font-mono text-xl font-semibold">{value}</div>
      {hint ? <p className="mt-1 text-xs text-muted-foreground">{hint}</p> : null}
    </CardContent>
  </Card>
)

const DimensionCard = ({
  title,
  items,
}: {
  title: string
  items: Array<{
    key: string
    label: string
    calls: number
    totalTokens: number
    costMicros: number
  }>
}): React.JSX.Element => (
  <Card>
    <CardHeader className="pb-2">
      <CardTitle className="text-sm">{title}</CardTitle>
    </CardHeader>
    <CardContent className="space-y-2">
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">暂无数据</p>
      ) : (
        items.slice(0, 8).map((item) => (
          <div key={item.key} className="flex items-center justify-between gap-3 text-sm">
            <span className="min-w-0 truncate">{item.label}</span>
            <span className="shrink-0 font-mono text-xs text-muted-foreground">
              {item.calls} 次 · {compactCount(item.totalTokens)} tok · {formatCost(item.costMicros)}
            </span>
          </div>
        ))
      )}
    </CardContent>
  </Card>
)
