'use client'

import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { AgentFileModel, AgentFileNode, AgentWorkspaceFile } from '@repo/shared'
import {
  Badge,
  Button,
  cn,
  ConfirmAction,
  SegmentedControl,
  toastError,
  toastSuccess,
} from '@repo/ui'
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  FolderIcon,
  ListTreeIcon,
  Maximize2Icon,
  RefreshCwIcon,
  Trash2Icon,
} from 'lucide-react'
import type { ServerClient } from './data'
import {
  FilePreviewBody,
  FilePreviewDialog,
  isHtml,
  isMarkdown,
  isPreviewTextItem,
  officeKind,
  type PreviewDialogItem,
} from '@/components/file-preview-dialog'
import { fileIconOf } from '@/components/file-type-icon'
import { copyText } from '@/lib/clipboard'
import { formatFileSize } from './attachment-utils'

/**
 * 会话右栏的**资源管理器**（设计 `docs/design/ai-file-manager.md` §8.3）。
 *
 * 导航里直接展开「文件」「工作区」两棵文件树，点文件在**右侧内嵌预览**（不再弹窗）。
 * 为什么把树放进导航而不是各占一个 tab：右栏现在是「导航 + 内容」的资源管理器形态
 * （三栏 1:2:3 的第三段），挑文件和看文件应该在同一屏里完成 ——
 * 每换一个文件就弹一层窗、关掉才回到列表，那是"查看器"而不是"资源管理器"。
 *
 * 两棵树仍**分开**：会话文件（OSS 持久）与工作区文件（临时盘）来源、生命周期、
 * 动作都不同（前者可删、后者不可），混在一棵树里会让"删了会不会没"变成猜谜。
 *
 * ## 数据与状态的分工
 *
 * - `useFileExplorer`：一次取好两棵树的行、展开态与当前选中文件。右栏只调用一次，
 *   展开态跨 tab / 内容切换保留（用户在树里翻到的位置不该因为点了一下「任务」就没了）；
 * - `FilesGroup`：导航里的一个分组（标题 + 工具 + 树）；
 * - `FilePreviewPane`：右侧预览（顶栏动作 + 正文）。正文分支在 `FilePreviewBody`，
 *   与预览弹窗共用一份，避免"弹窗里能看、右栏里看不了"。
 */

/** 导航 / 预览里的一份文件（树行、预览顶栏、删除动作都用它） */
export interface ExplorerFile {
  /** `ai:<path>` / `workspace:<path>`：跨两个来源也唯一 */
  id: string
  /** `ai_files.id`（会话文件才有；删除靠它） */
  fileId?: string
  source: 'ai' | 'workspace'
  path: string
  key?: string
  filename: string
  mediaType: string
  bytes: number
  /** 预览顶栏上的来源徽标 */
  badge: string
}

/** 拍平后的一行：目录与文件同形，靠 `depth` 缩进 */
export interface WorkspaceRow {
  path: string
  name: string
  depth: number
  type: 'dir' | 'file'
  /** 目录：直接子项数（收起时显示，区分空目录与被折起来） */
  childCount?: number
  file?: AgentWorkspaceFile
}

type WorkspaceTreeNode = {
  name: string
  path: string
  type: 'dir' | 'file'
  children?: WorkspaceTreeNode[]
  file?: AgentWorkspaceFile
}

export interface FileExplorer {
  // 会话文件（OSS）
  /** 会话详情里的 `aiFiles` 树（渲染用；计数 / 目录路径由下面几项给出） */
  sessionNodes: AgentFileNode[]
  sessionCount: number
  sessionExpanded: ReadonlySet<string>
  sessionDirPaths: string[]
  sessionAllExpanded: boolean
  toggleSessionDir: (path: string) => void
  toggleSessionAll: () => void

  // 工作区（临时盘）
  workspaceRows: WorkspaceRow[]
  workspaceCount: number
  workspaceExpanded: ReadonlySet<string>
  workspaceDirPaths: string[]
  workspaceAllExpanded: boolean
  workspaceLoading: boolean
  workspaceError: boolean
  /** 某页报告过「深度上限截断」：深层文件不在列表里 */
  workspaceDepthLimited: boolean
  workspaceIncludeCaches: boolean
  workspaceRefreshing: boolean
  toggleWorkspaceDir: (path: string) => void
  toggleWorkspaceAll: () => void
  toggleWorkspaceCaches: () => void
  refreshWorkspace: () => void

  // 选中与预览
  selected: ExplorerFile | null
  select: (file: ExplorerFile | null) => void
  previewItem: PreviewDialogItem | null
  previewText: string | null
  previewLoading: boolean
  /**
   * 全屏预览（`FilePreviewDialog`）的队列：当前文件所在那棵树的全部文件，
   * 顺序与树从上到下一致（会话文件走 `flattenSessionFiles`，工作区走清单顺序）。
   */
  previewQueue: ExplorerFile[]
  /** 队列项 → 弹窗条目（与内嵌预览共用同一个 `toPreviewItem`） */
  previewQueueItems: PreviewDialogItem[]
  /** 当前文件在队列里的下标；不在队列里为 -1 */
  previewQueueIndex: number
  /** 按队列下标切换当前文件（弹窗里上下切换 / 点文件树时右栏选中同步跟着走） */
  selectAt: (index: number) => void
  download: (file: ExplorerFile) => void
  remove: (file: ExplorerFile) => void
}

/**
 * 右栏文件资源管理器的一次性取数 + 状态。
 *
 * `files` 是会话详情里的 `aiFiles`（会话页已取好）；工作区清单这里自己按会话取，
 * 因为导航一打开就要显示工作区分组（不是"点进 tab 才查"）。
 */
export function useFileExplorer({
  client,
  conversationId,
  files,
}: {
  client: ServerClient
  conversationId?: string
  files: AgentFileNode[]
}): FileExplorer {
  const [selected, setSelected] = useState<ExplorerFile | null>(null)
  const [sessionExpanded, setSessionExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [workspaceExpanded, setWorkspaceExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [includeCaches, setIncludeCaches] = useState(false)
  const queryClient = useQueryClient()

  /**
   * 换会话就把选中清掉：同一个相对路径在新会话里可能是另一份文件，
   * 留着选中会让右侧"接着显示上一个会话的内容"，比空着更糟。
   */
  useEffect(() => {
    setSelected(null)
  }, [conversationId])

  /**
   * 工作区清单：**一次拿全量一维数组**，树在前端拼。
   *
   * 为什么不分页：树是给人看的，半加载的树会让人以为文件少了；服务端已经把依赖 / 构建 /
   * 缓存目录（`node_modules` / `.git` / `dist` …）排除掉，正常使用下条目量很小。
   * 模型工具 `workspace-files` 才分页 —— 那边是 token 预算问题。
   */
  const workspaceQuery = useQuery({
    queryKey: ['ai', 'workspace', conversationId ?? 'none', includeCaches],
    queryFn: () =>
      client.agent.file.workspace({
        conversationId: conversationId as string,
        includeCaches,
      }),
    enabled: Boolean(conversationId),
  })

  const workspaceItems = useMemo(
    () => workspaceQuery.data?.items ?? [],
    [workspaceQuery.data?.items],
  )
  const workspaceTree = useMemo(() => buildWorkspaceTree(workspaceItems), [workspaceItems])
  /**
   * 树 → **当前可见行**：未展开的目录只留自己那一行，子树整段不出现（默认全折叠）。
   *
   * 这里不再套虚拟滚动：可见行只来自**展开过的目录**，"全部展开"才是唯一的长列表场景，
   * 而工作区清单已经排除了依赖 / 构建目录，正常仓库量级下直接渲染更简单，
   * 也不会在导航里再套一层独立滚动区。
   */
  const workspaceRows = useMemo(
    () => flattenWorkspaceRows(workspaceTree, workspaceExpanded),
    [workspaceTree, workspaceExpanded],
  )

  const sessionFiles = useMemo(() => flattenSessionFiles(files), [files])
  const sessionDirPaths = useMemo(() => collectSessionDirPaths(files), [files])
  const workspaceDirPaths = useMemo(() => collectDirPaths(workspaceTree), [workspaceTree])
  const sessionAllExpanded =
    sessionDirPaths.length > 0 && sessionDirPaths.every((path) => sessionExpanded.has(path))
  const workspaceAllExpanded =
    workspaceDirPaths.length > 0 && workspaceDirPaths.every((path) => workspaceExpanded.has(path))

  const previewItem = useMemo(() => {
    if (!selected) return null
    return toPreviewItem(client, conversationId, selected)
  }, [selected, client, conversationId])

  /**
   * 全屏预览的队列：当前文件所在那棵树（会话文件 / 工作区）的全部文件。
   *
   * 点「全屏」时把整条队列交给 `FilePreviewDialog`：弹窗里的文件树、上一个 / 下一个都走它；
   * 弹窗里切文件走 `selectAt`，右栏的选中同步跟着走 —— 关掉弹窗看到的就是刚看的那份，
   * 而不是"弹窗里翻到第十个、右栏还停在第一个"。
   */
  const selectedSource = selected?.source ?? null
  const previewQueue = useMemo<ExplorerFile[]>(() => {
    if (selectedSource === null) return []
    return selectedSource === 'ai'
      ? sessionFiles.map(sessionFileOf)
      : workspaceItems.map(workspaceFileOf)
  }, [selectedSource, sessionFiles, workspaceItems])
  const previewQueueItems = useMemo(
    () => previewQueue.map((file) => toPreviewItem(client, conversationId, file)),
    [previewQueue, client, conversationId],
  )
  const previewQueueIndex = selected
    ? previewQueue.findIndex((file) => file.id === selected.id)
    : -1
  /** 弹窗里切文件：只换选中，正文查询 / 下载 / 删除都复用同一条链路 */
  const selectAt = (index: number): void => {
    const next = previewQueue[index]
    if (next) setSelected(next)
  }

  const textQuery = useQuery({
    queryKey: ['ai', 'file-preview', conversationId ?? 'none', selected?.id ?? 'none'],
    queryFn: () =>
      client.agent.file.preview({
        conversationId: conversationId as string,
        path: selected!.path,
        source: selected!.source,
      }),
    enabled: Boolean(conversationId && selected && previewItem && isPreviewTextItem(previewItem)),
  })

  /**
   * 删除会话文件（硬删：`ai_files` 行 + 对象存储一起删）。
   *
   * 会话文件树来自 `conversation/detail` 的 `aiFiles`，删完直接失效那条 query；
   * 工作区文件是另一套异步生命周期（`fs remove`），不提供删除入口。
   */
  const removeMutation = useMutation({
    mutationFn: async (fileId: string) => {
      if (!conversationId) throw new Error('缺少会话 id，无法删除文件')
      return client.agent.file.remove({ conversationId, fileId })
    },
    onSuccess: () => {
      toastSuccess('文件已删除')
      setSelected(null)
      void queryClient.invalidateQueries({ queryKey: ['ai', 'conversation', conversationId] })
    },
    onError: (error: unknown) => toastError(error instanceof Error ? error.message : '删除失败'),
  })

  const toggleSessionDir = (path: string): void => {
    setSessionExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }
  const toggleWorkspaceDir = (path: string): void => {
    setWorkspaceExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }
  const toggleSessionAll = (): void => {
    setSessionExpanded(sessionAllExpanded ? new Set<string>() : new Set(sessionDirPaths))
  }
  const toggleWorkspaceAll = (): void => {
    setWorkspaceExpanded(workspaceAllExpanded ? new Set<string>() : new Set(workspaceDirPaths))
  }

  /** 工作区文件先物化成临时 OSS 对象，再拿 inline / download 链接；不再让后端转发字节 */
  const workspaceUrl = async (target: ExplorerFile, download = false): Promise<string> => {
    const link = await client.agent.file.workspaceLink({
      conversationId: conversationId as string,
      path: target.path,
      download,
    })
    return link.url
  }

  const download = (target: ExplorerFile): void => {
    if (target.source === 'ai') {
      if (!target.key) return
      void client.storage
        .getDownloadUrl({ key: target.key, filename: target.filename })
        .then(({ url }) => {
          window.location.href = url
        })
      return
    }
    if (!conversationId) return
    void workspaceUrl(target, true).then((url) => {
      window.location.href = url
    })
  }

  return {
    sessionNodes: files,
    sessionCount: sessionFiles.length,
    sessionExpanded,
    sessionDirPaths,
    sessionAllExpanded,
    toggleSessionDir,
    toggleSessionAll,

    workspaceRows,
    workspaceCount: workspaceItems.length,
    workspaceExpanded,
    workspaceDirPaths,
    workspaceAllExpanded,
    workspaceLoading: workspaceQuery.isLoading,
    workspaceError: workspaceQuery.isError,
    workspaceDepthLimited: workspaceQuery.data?.depthLimited ?? false,
    workspaceIncludeCaches: includeCaches,
    workspaceRefreshing: workspaceQuery.isFetching,
    toggleWorkspaceDir,
    toggleWorkspaceAll,
    toggleWorkspaceCaches: () => setIncludeCaches((value) => !value),
    refreshWorkspace: () => void workspaceQuery.refetch(),

    selected,
    select: setSelected,
    previewItem,
    previewText: textQuery.data?.text ?? null,
    previewLoading: textQuery.isLoading,
    previewQueue,
    previewQueueItems,
    previewQueueIndex,
    selectAt,
    download,
    remove: (file) => {
      if (file.fileId) removeMutation.mutate(file.fileId)
    },
  }
}

/**
 * 导航里的一个文件分组：标题行（折叠 / 展开 + 工具）+ 树。
 *
 * 分组默认**展开**：资源管理器一打开就该看见文件，而不是再点一次「文件」。
 * 目录仍默认收起（树可能很深，全展开会把导航撑成一堵墙）。
 */
export function FilesGroup({
  explorer,
  view,
  title,
  onSelect,
}: {
  explorer: FileExplorer
  view: 'session' | 'workspace'
  title: string
  onSelect: (file: ExplorerFile) => void
}) {
  const [open, setOpen] = useState(true)
  const session = view === 'session'
  const count = session ? explorer.sessionCount : explorer.workspaceCount
  const dirPaths = session ? explorer.sessionDirPaths : explorer.workspaceDirPaths
  const allExpanded = session ? explorer.sessionAllExpanded : explorer.workspaceAllExpanded
  const toggleDir = session ? explorer.toggleSessionDir : explorer.toggleWorkspaceDir
  const toggleAll = session ? explorer.toggleSessionAll : explorer.toggleWorkspaceAll

  return (
    <section className="flex flex-col">
      <div className="flex items-center gap-0.5 rounded px-1.5 py-1.5 hover:bg-surface-2/40 lg:py-1">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-medium"
        >
          <ChevronDownIcon
            className={cn(
              'size-3.5 shrink-0 text-muted-foreground transition-transform',
              !open && '-rotate-90',
            )}
          />
          <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">{title}</span>
          {/* 工作区清单还在路上时别先报 0：那会被读成"没有文件" */}
          <span className="ml-auto shrink-0 text-[10px] tabular-nums text-muted-foreground">
            {session || !explorer.workspaceLoading ? count : '…'}
          </span>
        </button>
        {open ? (
          <div className="flex shrink-0 items-center">
            {/* 有目录才给「全部展开 / 收起」：树里全是文件时这个按钮没有意义 */}
            {dirPaths.length > 0 ? (
              <Button
                size="icon-sm"
                variant="ghost"
                className="size-8 lg:size-6"
                title={allExpanded ? '收起所有目录' : '展开所有目录'}
                aria-label={allExpanded ? '收起所有目录' : '展开所有目录'}
                onClick={toggleAll}
              >
                <ListTreeIcon className="size-3.5" />
              </Button>
            ) : null}
            {session ? null : (
              <>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className="size-8 lg:size-6"
                  title={explorer.workspaceIncludeCaches ? '隐藏缓存' : '显示缓存'}
                  aria-label={explorer.workspaceIncludeCaches ? '隐藏缓存' : '显示缓存'}
                  onClick={explorer.toggleWorkspaceCaches}
                >
                  {explorer.workspaceIncludeCaches ? (
                    <EyeOffIcon className="size-3.5" />
                  ) : (
                    <EyeIcon className="size-3.5" />
                  )}
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className="size-8 lg:size-6"
                  title="刷新工作区"
                  aria-label="刷新工作区"
                  disabled={explorer.workspaceRefreshing}
                  onClick={explorer.refreshWorkspace}
                >
                  <RefreshCwIcon
                    className={cn('size-3.5', explorer.workspaceRefreshing && 'animate-spin')}
                  />
                </Button>
              </>
            )}
          </div>
        ) : null}
      </div>

      {open ? (
        <div className="flex flex-col pb-1 pl-2">
          {session ? (
            explorer.sessionCount === 0 ? (
              <NavNote text="本会话还没有文件。发附件或 AI 提交后出现。" />
            ) : (
              // 会话文件树用递归渲染：层级来自 `children`，展开态决定子层出现与否
              <SessionTree
                nodes={explorer.sessionNodes}
                expanded={explorer.sessionExpanded}
                onToggle={toggleDir}
                selectedId={explorer.selected?.id ?? null}
                onSelect={onSelect}
              />
            )
          ) : explorer.workspaceLoading ? (
            <NavNote text="正在读取工作区…" />
          ) : explorer.workspaceError ? (
            <NavNote text="工作区读取失败（多副本部署下请以会话文件为准）" />
          ) : explorer.workspaceRows.length === 0 ? (
            <NavNote text="工作区还没有文件。AI 写文件后出现。" />
          ) : (
            <>
              {explorer.workspaceDepthLimited ? (
                <NavNote text="部分文件在更深的目录里，超出读取深度，未列出。" />
              ) : null}
              <WorkspaceTree
                rows={explorer.workspaceRows}
                expanded={explorer.workspaceExpanded}
                onToggle={toggleDir}
                selectedId={explorer.selected?.id ?? null}
                onSelect={onSelect}
              />
            </>
          )}
        </div>
      ) : null}
    </section>
  )
}

/** 导航里的一句说明（空态 / 加载 / 截断提示），比文件行再淡一档 */
function NavNote({ text }: { text: string }) {
  return <p className="px-2 py-1 text-[11px] leading-4 text-muted-foreground">{text}</p>
}

/** 会话文件树：目录可折叠，文件点一下进右侧预览 */
function SessionTree({
  nodes,
  expanded,
  onToggle,
  selectedId,
  onSelect,
}: {
  nodes: readonly AgentFileNode[]
  expanded: ReadonlySet<string>
  onToggle: (path: string) => void
  selectedId: string | null
  onSelect: (file: ExplorerFile) => void
}) {
  return (
    <>
      {nodes.map((node) => (
        <SessionNode
          key={node.path}
          node={node}
          depth={0}
          expanded={expanded}
          onToggle={onToggle}
          selectedId={selectedId}
          onSelect={onSelect}
        />
      ))}
    </>
  )
}

function SessionNode({
  node,
  depth,
  expanded,
  onToggle,
  selectedId,
  onSelect,
}: {
  node: AgentFileNode
  depth: number
  expanded: ReadonlySet<string>
  onToggle: (path: string) => void
  selectedId: string | null
  onSelect: (file: ExplorerFile) => void
}) {
  if (node.type === 'dir') {
    const open = expanded.has(node.path)
    const children = node.children ?? []
    return (
      <>
        <DirRow
          name={node.name}
          depth={depth}
          open={open}
          childCount={children.length}
          onToggle={() => onToggle(node.path)}
        />
        {open
          ? children.map((child) => (
              <SessionNode
                key={child.path}
                node={child}
                depth={depth + 1}
                expanded={expanded}
                onToggle={onToggle}
                selectedId={selectedId}
                onSelect={onSelect}
              />
            ))
          : null}
      </>
    )
  }
  const file = node.file
  if (!file) return null
  const target = sessionFileOf(file)
  return (
    <FileRow
      name={file.filename}
      depth={depth}
      active={selectedId === target.id}
      onClick={() => onSelect(target)}
    />
  )
}

function WorkspaceTree({
  rows,
  expanded,
  onToggle,
  selectedId,
  onSelect,
}: {
  rows: readonly WorkspaceRow[]
  expanded: ReadonlySet<string>
  onToggle: (path: string) => void
  selectedId: string | null
  onSelect: (file: ExplorerFile) => void
}) {
  return (
    <>
      {rows.map((row) => {
        if (row.type === 'dir') {
          return (
            <DirRow
              key={row.path}
              name={row.name}
              depth={row.depth}
              open={expanded.has(row.path)}
              childCount={row.childCount ?? 0}
              onToggle={() => onToggle(row.path)}
            />
          )
        }
        const file = row.file
        if (!file) return null
        const target = workspaceFileOf(file)
        return (
          <FileRow
            key={row.path}
            name={row.name}
            depth={row.depth}
            active={selectedId === target.id}
            onClick={() => onSelect(target)}
          />
        )
      })}
    </>
  )
}

/** 目录行：纯折叠开关（整行可点，键盘 / 读屏天然可用） */
function DirRow({
  name,
  depth,
  open,
  childCount,
  onToggle,
}: {
  name: string
  depth: number
  open: boolean
  childCount: number
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      title={open ? '收起' : '展开'}
      onClick={onToggle}
      style={{ paddingLeft: 6 + depth * 12 }}
      className="flex w-full items-center gap-1.5 rounded py-1.5 pr-1.5 text-left text-xs text-muted-foreground hover:bg-surface-2/60 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none lg:py-1"
    >
      <ChevronDownIcon
        className={cn('size-3.5 shrink-0 transition-transform', !open && '-rotate-90')}
      />
      <FolderIcon className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {/* 收起时给出里面有多少项：否则看不出是空目录还是被折起来了 */}
      {open || childCount === 0 ? null : <span className="shrink-0 text-[10px]">{childCount}</span>}
    </button>
  )
}

/** 文件行：点一下即选中并在右侧预览（下载 / 删除在预览顶栏，不挤在树里） */
function FileRow({
  name,
  depth,
  active,
  onClick,
}: {
  name: string
  depth: number
  active: boolean
  onClick: () => void
}) {
  const Icon = fileIconOf(name)
  return (
    <button
      type="button"
      onClick={onClick}
      title={name}
      aria-current={active ? 'true' : undefined}
      style={{ paddingLeft: 6 + depth * 12 + 20 }}
      className={cn(
        'flex w-full items-center gap-1.5 rounded py-1.5 pr-1.5 text-left text-xs focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none lg:py-1',
        active
          ? 'bg-surface-2 font-medium text-foreground'
          : 'text-foreground/80 hover:bg-surface-2/60',
      )}
    >
      <Icon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{name}</span>
    </button>
  )
}

/** 预览区：没选中文件时的空态 */
export function FilePreviewPane({ explorer }: { explorer: FileExplorer }) {
  const file = explorer.selected
  const item = explorer.previewItem
  /**
   * 全屏预览弹窗是否打开。
   *
   * 状态挂在这一层（不随选中文件重挂）：弹窗里上下切换文件只换 `selected`，
   * 弹窗本身不能被 `key={file.id}` 一起卸载 —— 否则翻到下一个文件窗就没了。
   */
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  if (!file || !item) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs text-muted-foreground">
        从左侧选一个文件，这里直接显示内容。
      </div>
    )
  }
  const queueIndex = explorer.previewQueueIndex
  /**
   * 队列里找不到当前文件（例如刚刷新完、文件已被删/改名）时退化成"只看这一份"：
   * 顶栏按钮点下去必须有反应，不能因为队列对不上就什么都不发生。
   */
  const dialogItems = queueIndex >= 0 ? explorer.previewQueueItems : [item]
  const dialogIndex = queueIndex >= 0 ? queueIndex : 0
  const targetOf = (id: string): ExplorerFile | null =>
    explorer.previewQueue.find((candidate) => candidate.id === id) ?? (file.id === id ? file : null)
  return (
    <>
      <FilePreviewContent
        key={file.id}
        file={file}
        item={item}
        text={explorer.previewText}
        loading={explorer.previewLoading}
        onDownload={() => explorer.download(file)}
        onRemove={() => explorer.remove(file)}
        onFullscreen={() => setFullscreenOpen(true)}
      />
      {/*
        全屏预览 = 打开旧的预览弹窗：它本身就是全视口弹窗，左侧文件清单、顶栏（文件名 / 计数 /
        预览↔代码 / 上一个下一个 / 删除 / 全屏）、底栏（复制 / 下载）都在。要再收掉 chrome 只看内容，
        用弹窗顶栏的「全屏」（F / Esc 退全屏）。弹窗里切文件走 `selectAt`，右栏选中同步。
      */}
      {fullscreenOpen ? (
        <FilePreviewDialog
          items={dialogItems}
          index={dialogIndex}
          onIndexChange={explorer.selectAt}
          onClose={() => setFullscreenOpen(false)}
          onDownload={(dialogItem) => {
            const target = targetOf(dialogItem.id)
            if (target) explorer.download(target)
          }}
          onRemove={(dialogItem) => {
            const target = targetOf(dialogItem.id)
            if (!target) return
            explorer.remove(target)
            // 删掉的那份不在队列里了，别让弹窗停在一个不存在的文件上
            setFullscreenOpen(false)
          }}
          text={explorer.previewText}
          loading={explorer.previewLoading}
        />
      ) : null}
    </>
  )
}

function FilePreviewContent({
  file,
  item,
  text,
  loading,
  onDownload,
  onRemove,
  onFullscreen,
}: {
  file: ExplorerFile
  item: PreviewDialogItem
  text: string | null
  loading: boolean
  onDownload: () => void
  onRemove: () => void
  /** 全屏预览（打开旧预览弹窗：文件树 + 顶栏 + 底栏，弹窗内可再切纯内容全屏） */
  onFullscreen: () => void
}) {
  const [codeMode, setCodeMode] = useState(false)
  const [copied, setCopied] = useState(false)

  const html = isHtml(item)
  const markdown = isMarkdown(item)
  const isText = isPreviewTextItem(item)
  /** 有专门渲染的文件（markdown / html）可以切代码视图 */
  const canToggleView = html || markdown
  const canCopy = (isText || html || markdown) && !loading && text !== null
  const canRemove = file.source === 'ai' && Boolean(file.fileId)

  const copy = async (): Promise<void> => {
    try {
      await copyText(text ?? '')
      setCopied(true)
      toastSuccess('已复制到剪贴板')
    } catch (error) {
      toastError(error instanceof Error ? error.message : String(error))
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="min-w-0 truncate text-xs font-medium">{file.filename}</span>
            <Badge variant="outline" className="shrink-0 text-[10px]">
              {file.badge}
            </Badge>
          </div>
          <p className="mt-0.5 truncate text-[11px] leading-4 text-muted-foreground">
            {file.path} · {formatFileSize(file.bytes)}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {canToggleView ? (
            /*
              用共享的 `SegmentedControl`：轨道 `surface-3` + 选中 `brand/12` 品牌淡底。
              原先这里是两个 Button 自己拼的（选中用 `secondary`），在纸面上只差 1.7% 明度，
              等于没有选中态（2026-12-03 反馈「tab 切换的 active 背景色不明显」）。
            */
            <SegmentedControl
              size="sm"
              className="mr-1"
              value={codeMode ? 'code' : 'preview'}
              options={[
                { value: 'preview', label: '预览' },
                { value: 'code', label: '代码' },
              ]}
              onValueChange={(next) => setCodeMode(next === 'code')}
            />
          ) : null}
          {canCopy ? (
            <Button
              variant="ghost"
              size="icon-sm"
              title={copied ? '已复制' : '复制内容'}
              aria-label={copied ? '已复制' : '复制内容'}
              onClick={() => void copy()}
            >
              {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="icon-sm"
            title="下载"
            aria-label="下载"
            onClick={onDownload}
          >
            <DownloadIcon className="size-3.5" />
          </Button>
          {canRemove ? (
            <ConfirmAction
              danger
              title={`删除「${file.filename}」？`}
              description="文件与对象存储里的内容会被立即删除，无法恢复。"
              okText="删除"
              onConfirm={onRemove}
              trigger={
                <Button variant="ghost" size="icon-sm" title="删除文件" aria-label="删除文件">
                  <Trash2Icon className="size-3.5" />
                </Button>
              }
            >
              删除
            </ConfirmAction>
          ) : null}
          {/* 全屏预览：和预览弹窗头部的全屏入口一样摆在最右 */}
          <Button
            variant="ghost"
            size="icon-sm"
            title="全屏预览"
            aria-label="全屏预览"
            onClick={onFullscreen}
          >
            <Maximize2Icon className="size-3.5" />
          </Button>
        </div>
      </header>

      {/* 正文贴边显示：外层的文件树已经有发丝线，再留 16px 会把代码往里缩一圈 */}
      <FilePreviewBody item={item} text={text} loading={loading} codeMode={codeMode} />
    </div>
  )
}

/** 选中文件 → 预览正文要用的视图模型（链接 / 字节按需异步取，不预先签） */
function toPreviewItem(
  client: ServerClient,
  conversationId: string | undefined,
  file: ExplorerFile,
): PreviewDialogItem {
  return {
    id: file.id,
    filename: file.filename,
    path: file.path,
    mediaType: file.mediaType,
    bytes: file.bytes,
    // 工作区文件走另一套生命周期，弹窗里不给删除入口（与内嵌预览的 canRemove 同口径）
    removable: file.source === 'ai' && Boolean(file.fileId),
    // 桶私有：二进制一律按需签短时地址；文本走 preview 接口，Office 走 loadBytes
    url: null,
    loadUrl:
      file.source === 'ai' && file.key && !isPreviewTextItem(file) && !officeKind(file)
        ? () =>
            client.storage
              .getDownloadUrl({ key: file.key!, filename: file.filename })
              .then((link) => link.url)
        : file.source === 'workspace' &&
            conversationId &&
            !isPreviewTextItem(file) &&
            !officeKind(file)
          ? async () => {
              const link = await client.agent.file.workspaceLink({
                conversationId,
                path: file.path,
              })
              return link.url
            }
          : undefined,
    loadBytes: officeKind(file)
      ? async () => {
          const link =
            file.source === 'ai'
              ? await client.storage.getDownloadUrl({ key: file.key!, filename: file.filename })
              : await client.agent.file.workspaceLink({
                  conversationId: conversationId as string,
                  path: file.path,
                })
          const response = await fetch(link.url)
          if (!response.ok) throw new Error(`对象存储读取失败（HTTP ${response.status}）`)
          return response.arrayBuffer()
        }
      : undefined,
  }
}

const sessionFileOf = (file: AgentFileModel): ExplorerFile => ({
  id: `ai:${file.path}`,
  fileId: file.id,
  source: 'ai',
  path: file.path,
  key: file.key,
  filename: file.filename,
  mediaType: file.mediaType,
  bytes: file.bytes,
  badge: file.source === 'user' ? '用户上传' : 'AI 生成',
})

const workspaceFileOf = (file: AgentWorkspaceFile): ExplorerFile => ({
  id: `workspace:${file.path}`,
  source: 'workspace',
  path: file.path,
  filename: file.path.split('/').pop() ?? file.path,
  mediaType: mediaTypeOf(file.path),
  bytes: file.bytes,
  badge: '工作区',
})

/** 会话文件树 → 当前预览队列（深度优先，与树里从上到下的顺序一致） */
function flattenSessionFiles(nodes: readonly AgentFileNode[]): AgentFileModel[] {
  const result: AgentFileModel[] = []
  const walk = (list: readonly AgentFileNode[]) => {
    for (const node of list) {
      if (node.type === 'dir') {
        walk(node.children ?? [])
      } else if (node.file) {
        result.push(node.file)
      }
    }
  }
  walk(nodes)
  return result
}

/** 会话文件树里所有目录的路径（「全部展开 / 收起」用；顺序无所谓） */
function collectSessionDirPaths(nodes: readonly AgentFileNode[]): string[] {
  const result: string[] = []
  const walk = (list: readonly AgentFileNode[]) => {
    for (const node of list) {
      if (node.type !== 'dir') continue
      result.push(node.path)
      walk(node.children ?? [])
    }
  }
  walk(nodes)
  return result
}

/**
 * 树 → 当前可见行；未展开的目录只留自己那一行，子树整段不出现（默认全折叠）。
 *
 * 拍平让「收起 = 真的少行」（渲染层按行输出，不靠 CSS 隐藏），也让展开态的增删
 * 与渲染顺序解耦 —— 树本身仍是 `children` 结构，行只是它的一个可见视图。
 */
export function flattenWorkspaceRows(
  nodes: readonly WorkspaceTreeNode[],
  expanded: ReadonlySet<string>,
  depth = 0,
): WorkspaceRow[] {
  const rows: WorkspaceRow[] = []
  for (const node of nodes) {
    if (node.type === 'dir') {
      const children = node.children ?? []
      rows.push({
        path: node.path,
        name: node.name,
        depth,
        type: 'dir',
        childCount: children.length,
      })
      if (expanded.has(node.path)) {
        rows.push(...flattenWorkspaceRows(children, expanded, depth + 1))
      }
    } else if (node.file) {
      rows.push({ path: node.path, name: node.name, depth, type: 'file', file: node.file })
    }
  }
  return rows
}

const extOf = (filename: string): string => {
  const base = filename.split('/').pop() ?? filename
  const index = base.lastIndexOf('.')
  return index > 0 ? base.slice(index + 1).toLowerCase() : ''
}

const mediaTypeOf = (filename: string): string => {
  const ext = extOf(filename)
  const map: Record<string, string> = {
    pdf: 'application/pdf',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    txt: 'text/plain',
    md: 'text/markdown',
    html: 'text/html',
    htm: 'text/html',
    json: 'application/json',
    csv: 'text/csv',
  }
  return map[ext] ?? 'application/octet-stream'
}

/** 工作区树里所有目录的路径（「全部展开 / 收起」用） */
function collectDirPaths(nodes: readonly WorkspaceTreeNode[]): string[] {
  const result: string[] = []
  const walk = (list: readonly WorkspaceTreeNode[]) => {
    for (const node of list) {
      if (node.type !== 'dir') continue
      result.push(node.path)
      walk(node.children ?? [])
    }
  }
  walk(nodes)
  return result
}

function buildWorkspaceTree(items: AgentWorkspaceFile[]): WorkspaceTreeNode[] {
  const root: WorkspaceTreeNode[] = []
  const dirs = new Map<string, WorkspaceTreeNode>()
  for (const file of items) {
    const segments = file.path.split('/').filter(Boolean)
    let list = root
    let acc = ''
    for (let index = 0; index < segments.length - 1; index += 1) {
      acc = acc ? `${acc}/${segments[index]}` : segments[index]
      let dir = dirs.get(acc)
      if (!dir) {
        dir = { name: segments[index], path: acc, type: 'dir', children: [] }
        dirs.set(acc, dir)
        list.push(dir)
      }
      list = dir.children!
    }
    list.push({
      name: segments[segments.length - 1] ?? file.path,
      path: file.path,
      type: 'file',
      file,
    })
  }
  const sort = (nodes: WorkspaceTreeNode[]): void => {
    nodes.sort((left, right) =>
      left.type === right.type
        ? left.name.localeCompare(right.name, 'zh-Hans-CN')
        : left.type === 'dir'
          ? -1
          : 1,
    )
    for (const node of nodes) if (node.children) sort(node.children)
  }
  sort(root)
  return root
}
