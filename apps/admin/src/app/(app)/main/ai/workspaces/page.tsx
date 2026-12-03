'use client'

import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { WorkspaceBackend, WorkspaceModel } from '@repo/shared'
import { Button, cn, IconText, PageToolbar, Tag, toastError, toastSuccess } from '@repo/ui'
import {
  BoxesIcon,
  FolderOpenIcon,
  ShieldAlertIcon,
  PlayIcon,
  PlusIcon,
  SquareIcon,
  Trash2Icon,
  UserRoundIcon,
} from 'lucide-react'
import { useServerClient } from '@/lib/server-client'
import { CreateWorkspaceDialog } from '@/components/create-workspace-dialog'
import { WorkspaceFilesDialog } from './workspace-files-dialog'
import { useAuthStore } from '@/stores/auth.store'

const fail = (error: unknown): void =>
  toastError(error instanceof Error ? error.message : String(error))

const BACKEND_LABEL: Record<WorkspaceBackend, string> = {
  local: '本地',
  container: '容器',
  microvm: 'MicroVM',
}

/**
 * 工作区（`/main/ai/workspaces`）：AI 执行环境的控制面。
 *
 * 口径（见 `docs/design/workspace.md` §7）：
 * - 这里的「启动 / 停止」只写**期望状态**并调执行面；容器实际是否在跑看卡片上的实时标签；
 * - 每个管理员创建时自动有一条默认工作区，默认工作区不能删；
 * - 空闲 2 小时后执行面会回收容器（实际状态变化，不回写期望状态）。
 */
export default function WorkspacesPage() {
  const client = useServerClient()
  const queryClient = useQueryClient()
  const [createOpen, setCreateOpen] = useState(false)
  /** 正在看文件的工作区（`null` = 弹窗关闭） */
  const [filesOf, setFilesOf] = useState<WorkspaceModel | null>(null)

  const { data = [], isLoading } = useQuery({
    queryKey: ['workspaces'],
    queryFn: () => client.workspace.list(),
  })
  // 部署级信息：沙箱关着的时候要显式提示（命令会以服务进程身份执行）
  const { data: serverInfo } = useQuery({
    queryKey: ['workspace-server-info'],
    queryFn: () => client.workspace.serverInfo(),
    staleTime: 60_000,
  })

  const invalidate = (): Promise<void> =>
    queryClient.invalidateQueries({ queryKey: ['workspaces'] })

  const start = useMutation({
    mutationFn: (id: string) => client.workspace.start({ id }),
    onSuccess: async () => {
      toastSuccess('已启动')
      await invalidate()
    },
    onError: fail,
  })

  const stop = useMutation({
    mutationFn: (id: string) => client.workspace.stop({ id }),
    onSuccess: async () => {
      toastSuccess('已停止')
      await invalidate()
    },
    onError: fail,
  })

  const remove = useMutation({
    mutationFn: (id: string) => client.workspace.remove({ id }),
    onSuccess: async () => {
      toastSuccess('已删除')
      await invalidate()
    },
    onError: fail,
  })

  const busy = start.isPending || stop.isPending || remove.isPending

  const sandboxOff =
    (serverInfo?.sandbox as { mode?: string } | undefined)?.mode === 'off' ||
    (serverInfo?.sandbox as { sandbox?: boolean } | undefined)?.sandbox === false
  // 沙箱开关只影响本机（host）工作区；全是容器工作区时提示没有意义，不显示
  const hasHostWorkspace = data.some((item) => item.driver === 'host' || item.backend === 'local')

  return (
    <div className="flex flex-col gap-4 p-4 sm:py-6">
      <PageToolbar
        title="工作区"
        description="AI 执行环境：会话在里面跑命令、读写文件。容器按需启动，空闲 2 小时后回收。"
        extra={
          <Button onClick={() => setCreateOpen(true)}>
            <PlusIcon className="size-4" />
            新建工作区
          </Button>
        }
      />
      {sandboxOff && hasHostWorkspace ? (
        <div className="flex items-start gap-2 rounded-md border border-warning/25 bg-warning/5 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
          <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <span>
            <span className="font-medium text-foreground">命令沙箱已关闭</span>
            ：工作区里的命令会以服务进程身份执行，没有系统级隔离，仅建议自托管单机使用。
          </span>
        </div>
      ) : null}

      {isLoading ? (
        <p className="text-sm text-muted-foreground">加载中…</p>
      ) : data.length === 0 ? (
        <p className="text-sm text-muted-foreground">还没有工作区，点右上角新建一个。</p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {data.map((item) => (
            <WorkspaceCard
              key={item.id}
              item={item}
              busy={busy}
              onStart={(id) => start.mutate(id)}
              onStop={(id) => stop.mutate(id)}
              onRemove={(id) => remove.mutate(id)}
              onFiles={() => setFilesOf(item)}
            />
          ))}
        </div>
      )}

      <CreateWorkspaceDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={invalidate}
      />

      <WorkspaceFilesDialog client={client} workspace={filesOf} onClose={() => setFilesOf(null)} />
    </div>
  )
}

function WorkspaceCard({
  item,
  busy,
  onStart,
  onStop,
  onRemove,
  onFiles,
}: {
  item: WorkspaceModel
  busy: boolean
  onStart: (id: string) => void
  onStop: (id: string) => void
  onRemove: (id: string) => void
  /** 打开这个工作区的文件弹窗（未运行时入口禁用） */
  onFiles: () => void
}) {
  const me = useAuthStore((s) => s.adminInfo?.id)
  const running = item.runtime.state === 'running'
  /**
   * 运行态：一个取值喂三处 —— 状态点、状态文字、左上角图标色片（**颜色 + 文案成对**，§2.5）。
   * 图标色片跟着状态变色，卡片一眼就能分"在跑 / 停了"，而不是四张一模一样的白卡
   * （2026-12-03 反馈「工作区的卡片太素了」）。
   */
  const state = running
    ? {
        label: '运行中',
        chip: 'bg-success/10 text-success',
        dot: 'bg-success',
        text: 'text-success',
      }
    : item.desiredStatus === 'running'
      ? {
          label: '启动中',
          chip: 'bg-warning/12 text-warning',
          dot: 'bg-warning',
          text: 'text-warning',
        }
      : item.runtime.state === 'unknown'
        ? {
            label: '不可用',
            chip: 'bg-destructive/10 text-destructive',
            dot: 'bg-destructive',
            text: 'text-destructive',
          }
        : {
            label: '已停止',
            chip: 'bg-surface-2 text-muted-foreground',
            dot: 'bg-muted-foreground/50',
            text: 'text-muted-foreground',
          }
  return (
    /*
      卡片分三段：**头部**（图标色片 + 名称 + 状态）/ **运行规格**（chips + 落盘位置）/ **操作**（发丝线分开）。
      加这三样是为了让卡片"有内容"而不是四张白板：① 图标色片跟随运行态变色（还有一层语义）；
      ② 名称放大到 15px，和下面的 chips 拉开层级；③ 操作区用一条发丝线托底，按钮不再悬在空白里。
    */
    <div className="flex h-full flex-col rounded-xl bg-card p-4 ring-1 ring-border/70 transition-colors hover:ring-brand/40">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className={cn('grid size-9 shrink-0 place-items-center rounded-lg', state.chip)}
            aria-hidden
          >
            <BoxesIcon className="size-4" />
          </span>
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[15px] font-medium">{item.name}</span>
            {item.isDefault ? <Tag>默认</Tag> : null}
            {item.ownerId !== me ? (
              <IconText
                icon={<UserRoundIcon />}
                size="small"
                className="text-muted-foreground"
                tooltip={`所属用户：${item.ownerName ?? item.ownerId}`}
                aria-label={`所属用户：${item.ownerName ?? item.ownerId}`}
              />
            ) : null}
          </div>
        </div>
        {/* 状态：小圆点 + 文案（颜色 + 文字成对，不靠单一色相表达） */}
        <span className="flex shrink-0 items-center gap-1.5 text-xs">
          <span className={cn('size-1.5 rounded-full', state.dot)} aria-hidden />
          <span className={state.text}>{state.label}</span>
        </span>
      </div>

      {/*
        一行"运行规格"chips：语言 / 驱动 / 镜像 / 文件权限 —— 扫一眼就知道这个工作区怎么跑的。
        原先是一条 `text-xs text-muted-foreground` 的长句（`容器 · 默认镜像 · container · 可写`），
        和标题同权重、又没有分隔，读起来是一行灰字（2026-12-03 反馈）。
      */}
      <div className="mt-3 flex flex-wrap items-center gap-1">
        <Tag color="processing">{BACKEND_LABEL[item.backend]}</Tag>
        <Tag>{item.driver ?? '自动'}</Tag>
        <Tag>{item.image ?? '默认镜像'}</Tag>
        <Tag color={item.fileAccess === 'write' ? 'warning' : 'default'}>
          {item.fileAccess === 'write' ? '可写' : '只读'}
        </Tag>
      </div>

      {/* 落盘位置：技术字段走等宽字体，压成一行，悬停看完整值 */}
      <p
        className="mt-2 truncate font-mono text-[11px] text-muted-foreground"
        title={item.root ?? undefined}
      >
        {item.root ?? '容器内 /workspace（临时）'}
      </p>

      <div className="mt-auto flex items-center gap-2 border-t border-border/60 pt-3">
        {running ? (
          <Button size="sm" variant="outline" onClick={() => onStop(item.id)} disabled={busy}>
            <SquareIcon className="size-3.5" />
            停止
          </Button>
        ) : (
          <Button size="sm" onClick={() => onStart(item.id)} disabled={busy}>
            <PlayIcon className="size-3.5" />
            启动
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          onClick={onFiles}
          disabled={busy || !running}
          title={running ? '查看工作区文件' : '工作区未运行，先启动再查看文件'}
        >
          <FolderOpenIcon className="size-3.5" />
          文件
        </Button>
        {item.isDefault ? null : (
          <Button size="sm" variant="ghost" onClick={() => onRemove(item.id)} disabled={busy}>
            <Trash2Icon className="size-3.5" />
            删除
          </Button>
        )}
      </div>
    </div>
  )
}
