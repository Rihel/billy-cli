'use client'

import { useEffect, useMemo, useRef, useState, type ReactNode, type UIEvent } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { usePathname } from 'next/navigation'
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query'
import { useForm } from '@tanstack/react-form'
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  IconText,
  ModalForm,
  Sheet,
  SheetContent,
  SheetTitle,
  toastSuccess,
  useDisclosure,
  useIsMobile,
  useStream,
} from '@repo/ui'
import {
  STREAM_CONVERSATION_RUN_CHANGED_EVENT,
  STREAM_CONVERSATION_RUN_STARTED_EVENT,
  STREAM_CONVERSATION_TITLE_CHANGED_EVENT,
  ConversationRunChangedEventSchema,
  ConversationRunStartedEventSchema,
  ConversationTitleChangedEventSchema,
  type AgentConversationModel,
  type AppPageQueryResponse,
  type WorkspaceModel,
} from '@repo/shared'
// 可拖动分栏：`components/ui/*` 属重型基础组件，走子路径按需引入（不进 barrel，带扩展名）
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
  usePanelRef,
} from '@repo/ui/components/ui/resizable.tsx'
import { FolderPlusIcon, PanelLeftCloseIcon, PlusIcon, RefreshCwIcon } from 'lucide-react'
import { useServerClient } from '@/lib/server-client'
import { useAuthStore } from '@/stores/auth.store'
import { AccountMenu, AppBrand } from '@/components/AppNav'
import { ThemeToggle } from '@/components/ThemeToggle'
import { conversationPath, newConversationPath, CHAT_ROOT } from './routes'
import { CreateWorkspaceDialog } from '@/components/create-workspace-dialog'
import { ChatShellContext } from './chat-shell-context'
// 会话列表主体（桌面侧栏 + 手机抽屉共用一份，见该文件顶部说明）
import { BackToAdmin } from './back-to-admin'
import { ConversationGroupList } from './conversation-list'

/**
 * 会话页的**外层壳**：左侧会话列表（库里的真相），右侧对话区。
 *
 * 为什么做成路由的 `layout`（而不是页面里的一个 `<aside>`）：
 * 会话列表**不随会话切换重挂载** —— 切换会话只换右侧内容，
 * 列表的滚动位置、TanStack Query 的缓存、刷新按钮的状态都保持原样；
 * 同时"每个会话一个地址"由 `<Link href>` 表达（可新开标签、可前进后退）。
 *
 * 列表的真相来自 `POST /agent/conversation/list`；页面在首轮问答后
 * `invalidateQueries(['ai','conversations'])` 刷新它（同一个 QueryClient，不需要 prop 传递）。
 *
 * 布局口径（两条都踩过）：
 * - **铺满内容区**：不写 `mx-auto max-w-*` —— 宽屏下那会把整页收窄成中间一条、两侧留大白；
 *   由内容区自己撑满，滚动与换行交给内部容器处理。
 * - **分栏可拖动**：两栏之间是可拖动的分隔条（`@repo/ui` 的 resizable，即 shadcn 封装的
 *   `react-resizable-panels`）。三栏默认按 **1:2:3**（会话列表 : 对话 : 右侧面板）给宽，
 *   窗口变宽时按比例吸收；拖过之后就按用户拖的结果。
 */

/**
 * 会话栏的默认 / 最小 / 最大宽度。
 *
 * **默认 1/6（≈16.67%）**，窗口变宽时按比例吸收；最小 / 最大仍用像素收口：
 * 180px 以下标题全被截断，420px 以上列表只剩空白。内层的「对话 : 右栏」按 45:55 分
 * （见 `chat-conversation.tsx`），三栏合起来大约是 1 : 2.25 : 2.75。
 */
const SIDEBAR_WIDTH = { default: '16.67%', min: 180, max: 420 } as const

/** 会话列表每页条数；触底自动取下一页（会话可能几十上百条，不能只拉第一页） */
const CONVERSATION_PAGE_SIZE = 30

export default function ChatLayout({ children }: { children: ReactNode }) {
  const client = useServerClient()
  const pathname = usePathname()
  const router = useRouter()
  const queryClient = useQueryClient()
  const me = useAuthStore((s) => s.adminInfo?.id)
  const renameDialog = useDisclosure<AgentConversationModel>()
  const removeDialog = useDisclosure<AgentConversationModel>()
  const conversationsQuery = useInfiniteQuery({
    queryKey: ['ai', 'conversations'],
    queryFn: ({ pageParam }) =>
      client.agent.conversation.list({
        page: pageParam,
        size: CONVERSATION_PAGE_SIZE,
        includeDeleted: false,
      }),
    initialPageParam: 1,
    getNextPageParam: (lastPage) =>
      lastPage.page * lastPage.size < lastPage.total ? lastPage.page + 1 : undefined,
  })

  /**
   * 运行态**事件驱动**：服务端在根 run 的活跃状态变化时推 `conversation.run.changed`
   * （频道 `ai:owner:{ownerId}`，由服务端按登录身份派生订阅，客户端不传频道）。
   *
   * 原先是「缓存里有 running 才每 5s 拉一次列表」的**条件轮询** —— 拿定时器去猜服务端状态。
   * 而状态变化点全在服务端（开跑 / 收尾 / 挂起 / 停止 / 看门狗判超时 / 重启恢复 / 删会话），
   * 事件本来就该负责这件事；现在空闲时零请求、跑完立刻灭灯。
   *
   * 收到事件只**覆盖 `running` 一个字段**，不整份重拉；但"跑完了"还要顺带刷新标题 / 轮数 /
   * 排序（收尾时一起变），所以 `running=false` 时补一次失效 —— 一次运行结束只多一个请求。
   */
  const stream = useMemo(() => client.createStream(), [client])
  const { state: streamState } = useStream(stream, {
    [STREAM_CONVERSATION_RUN_CHANGED_EVENT]: (raw) => {
      const parsed = ConversationRunChangedEventSchema.safeParse(raw)
      if (!parsed.success) return
      const { conversationId, running } = parsed.data
      const cached = queryClient.getQueryData<
        InfiniteData<AppPageQueryResponse<AgentConversationModel>>
      >(['ai', 'conversations'])
      const known =
        cached?.pages.some((page) => page.items.some((item) => item.id === conversationId)) ?? false
      queryClient.setQueryData<InfiniteData<AppPageQueryResponse<AgentConversationModel>>>(
        ['ai', 'conversations'],
        (current) =>
          current
            ? {
                ...current,
                pages: current.pages.map((page) => ({
                  ...page,
                  items: page.items.map((item) =>
                    item.id === conversationId ? { ...item, running } : item,
                  ),
                })),
              }
            : current,
      )
      queryClient.setQueryData<AgentConversationModel>(
        ['ai', 'conversation', conversationId],
        (current) => (current ? { ...current, running } : current),
      )
      // 两种情况补一次列表：
      // - 跑完了：标题 / 轮数 / 排序在收尾时一起变，只改 running 不够；
      // - 这条会话不在缓存里（别的标签页新建的）：光改字段加不出一行来。
      // 缓存还没建立时不补：初始请求本来就会把真相带回来。
      if (!running || (cached && !known)) {
        void queryClient.invalidateQueries({ queryKey: ['ai', 'conversations'] })
      }
      // 运行态变了 → 会话页那份"当前是否有活动 run"的对账查询立刻重拉一次：
      // 排队消息 / 子 agent 唤醒是**服务端自己起跑**的，页面只能靠这一步接回流。
      void queryClient.invalidateQueries({ queryKey: ['ai', 'active-run', conversationId] })
    },
    /**
     * 首轮命名的结果：命名与主回答**并行**跑，名字可能比回答先到。
     *
     * 只改标题这一个字段（列表行 + 会话详情各一处），不整份重拉 —— 名字变了不代表
     * 轮数 / 排序 / 运行态变了，那些由 `conversation.run.changed` 负责。
     * 会话不在缓存里（别的标签页刚建）就失效重拉，否则光改字段加不出一行来。
     */
    [STREAM_CONVERSATION_TITLE_CHANGED_EVENT]: (raw) => {
      const parsed = ConversationTitleChangedEventSchema.safeParse(raw)
      if (!parsed.success) return
      const { conversationId, title } = parsed.data
      const cached = queryClient.getQueryData<
        InfiniteData<AppPageQueryResponse<AgentConversationModel>>
      >(['ai', 'conversations'])
      const known =
        cached?.pages.some((page) => page.items.some((item) => item.id === conversationId)) ?? false
      queryClient.setQueryData<InfiniteData<AppPageQueryResponse<AgentConversationModel>>>(
        ['ai', 'conversations'],
        (current) =>
          current
            ? {
                ...current,
                pages: current.pages.map((page) => ({
                  ...page,
                  items: page.items.map((item) =>
                    item.id === conversationId ? { ...item, title } : item,
                  ),
                })),
              }
            : current,
      )
      queryClient.setQueryData<AgentConversationModel>(
        ['ai', 'conversation', conversationId],
        (current) => (current ? { ...current, title } : current),
      )
      if (cached && !known) {
        void queryClient.invalidateQueries({ queryKey: ['ai', 'conversations'] })
      }
    },
    /**
     * 新开一轮：排队中的用户消息 / 子 agent 完成唤醒在服务端起跑时**没有前端连接**。
     * 收到事件就把该会话标成 running，并让会话页去 `/agent/run/stream` 接流；
     * 不在这里直接 resume：布局层不持有 `useChat` 实例，接流归会话页（`chat-conversation`）。
     */
    [STREAM_CONVERSATION_RUN_STARTED_EVENT]: (raw) => {
      const parsed = ConversationRunStartedEventSchema.safeParse(raw)
      if (!parsed.success) return
      const { conversationId } = parsed.data
      queryClient.setQueryData<AgentConversationModel>(
        ['ai', 'conversation', conversationId],
        (current) => (current ? { ...current, running: true } : current),
      )
      void queryClient.invalidateQueries({ queryKey: ['ai', 'active-run', conversationId] })
      void queryClient.invalidateQueries({ queryKey: ['ai', 'conversations'] })
    },
  })

  /**
   * 重连后的**对账**：推流是 at-most-once（服务端不做回放），而页面隐藏时连接会断开
   * （`HttpStreamClient` 默认 `openWhenHidden: false`）—— 切标签页是常态，断线期间的事件会丢。
   * 所以每次重新 `open` 都补拉一次列表：这不是轮询，是"连上先对齐真相"。
   *
   * 首次 `open` 跳过：挂载时列表本来就在拉，不必多打一次。
   */
  const streamOpened = useRef(false)
  useEffect(() => {
    if (streamState !== 'open') return
    if (!streamOpened.current) {
      streamOpened.current = true
      return
    }
    void queryClient.invalidateQueries({ queryKey: ['ai', 'conversations'] })
  }, [streamState, queryClient])

  /**
   * 改名 / 删除后要刷新的两份缓存：
   * - 侧栏列表（标题、有没有这条）；
   * - 该会话的详情（页头标题、agentKey）。
   */
  const invalidateConversation = (conversationId: string) => {
    void queryClient.invalidateQueries({ queryKey: ['ai', 'conversations'] })
    void queryClient.invalidateQueries({
      queryKey: ['ai', 'conversation', conversationId],
    })
  }

  const renameMutation = useMutation({
    mutationFn: (input: { conversationId: string; title: string }) =>
      client.agent.conversation.rename(input),
    onSuccess: (conversation) => {
      invalidateConversation(conversation.id)
      toastSuccess('已重命名')
      renameDialog.close()
    },
  })

  const removeMutation = useMutation({
    mutationFn: (conversationId: string) => client.agent.conversation.remove({ conversationId }),
    onSuccess: (_result, conversationId) => {
      invalidateConversation(conversationId)
      toastSuccess('已删除会话')
      removeDialog.close()
      // 删掉的正是当前打开的那个 → 回到「新会话」，别停在一个已经打不开的地址上
      if (pathname === conversationPath(conversationId)) router.push(newConversationPath())
    },
  })

  const renameForm = useForm({
    defaultValues: { title: '' },
    onSubmit: async ({ value }) => {
      const target = renameDialog.data
      if (!target) return
      await renameMutation.mutateAsync({
        conversationId: target.id,
        title: value.title,
      })
    },
  })

  const items = useMemo(
    () => conversationsQuery.data?.pages.flatMap((page) => page.items) ?? [],
    [conversationsQuery.data],
  )
  const isNewRoute = pathname === newConversationPath()
  const isRoot = pathname === CHAT_ROOT

  // ── 工作区：会话页左侧按工作区分组，可直接在工作区下建会话 ──
  const workspacesQuery = useQuery<WorkspaceModel[]>({
    queryKey: ['workspaces'],
    queryFn: () => client.workspace.list(),
  })
  const [createWorkspaceOpen, setCreateWorkspaceOpen] = useState(false)
  // 折叠的工作区（点文件夹名收起 / 展开）
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const toggleGroup = (key: string): void =>
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  const groups = useMemo(() => {
    const workspaceList = workspacesQuery.data ?? []
    const byId = new Map<string, AgentConversationModel[]>()
    const ungrouped: AgentConversationModel[] = []
    for (const conversation of items) {
      if (conversation.workspaceId) {
        const list = byId.get(conversation.workspaceId) ?? []
        list.push(conversation)
        byId.set(conversation.workspaceId, list)
      } else {
        ungrouped.push(conversation)
      }
    }
    const result: Array<{
      key: string
      workspaceId: string | null
      name: string
      ownerId: string | null
      ownerName: string | null
      conversations: AgentConversationModel[]
    }> = workspaceList.map((workspace) => ({
      key: workspace.id,
      workspaceId: workspace.id,
      name: workspace.isDefault ? `${workspace.name}（默认）` : workspace.name,
      ownerId: workspace.ownerId,
      ownerName: workspace.ownerName,
      conversations: byId.get(workspace.id) ?? [],
    }))
    if (ungrouped.length > 0) {
      result.push({
        key: 'ungrouped',
        workspaceId: null,
        name: '未分组',
        ownerId: null,
        ownerName: null,
        conversations: ungrouped,
      })
    }
    return result
  }, [items, workspacesQuery.data])

  const createInWorkspace = useMutation({
    mutationFn: (workspaceId: string) => client.agent.conversation.create({ workspaceId }),
    onSuccess: async (conversation) => {
      await queryClient.invalidateQueries({ queryKey: ['ai', 'conversations'] })
      router.push(conversationPath(conversation.id))
    },
  })

  const removeWorkspace = useMutation({
    mutationFn: (workspaceId: string) => client.workspace.remove({ id: workspaceId }),
    onSuccess: async () => {
      toastSuccess('工作区已删除')
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workspaces'] }),
        queryClient.invalidateQueries({ queryKey: ['ai', 'conversations'] }),
      ])
    },
  })

  /**
   * 触底加载下一页。会话可能有几十条，第一页永远只有 20/30 条；
   * 不取下一页时用户滚到底会以为“列表就这些了”。
   */
  const handleListScroll = (event: UIEvent<HTMLDivElement>) => {
    const element = event.currentTarget
    if (element.scrollHeight - element.scrollTop - element.clientHeight > 80) return
    if (!conversationsQuery.hasNextPage || conversationsQuery.isFetchingNextPage) return
    void conversationsQuery.fetchNextPage()
  }
  // 窄屏（<1024px）不放列表栏：分栏需要宽度，手机上两栏都挤成一条
  // （`useIsMobile` 首帧与 SSR 一致返回 false，挂载后再纠正 —— 与 Sidebar 同一套口径）
  const isMobile = useIsMobile()

  useEffect(() => {
    // 手机端点会话后地址变化，抽屉自动收起
    setMobileListOpen(false)
  }, [pathname])

  // 会话列表可收起：分栏本身留在原来的位置，宽度收到 0，右侧对话区不卸载（页面状态不丢）
  const sidebarRef = usePanelRef()
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [mobileListOpen, setMobileListOpen] = useState(false)

  const collapseSidebar = () => {
    if (!sidebarRef.current) return
    sidebarRef.current.collapse()
    setSidebarCollapsed(true)
  }

  const expandSidebar = () => {
    if (!sidebarRef.current) return
    sidebarRef.current.expand()
    setSidebarCollapsed(false)
  }

  /**
   * 收起判据 = **比最小展开宽度还窄**（不再是"等于某个导轨宽度"）：
   * 收到 0 才算收起，0<w<180 这一小段是拖拽过程中的过渡态。
   *
   * 为什么还要 `snapTimer`：分栏库在拖拽松手时不一定每回都吸附到 `collapsedSize`，
   * 实测出现停在 ~70px 的情况 —— 那会留下一条既不是会话栏、也不是收起态的空白窄条。
   * 所以**宽度停住 160ms 后仍在过渡带里**就主动收成 0；每次 resize 都清掉定时器，
   * 正常拖动过程中不会误触发。
   */
  const snapTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const handleSidebarResize = (panelSize: { inPixels: number }) => {
    const width = panelSize.inPixels
    setSidebarCollapsed(width < SIDEBAR_WIDTH.min - 4)
    if (snapTimer.current) clearTimeout(snapTimer.current)
    if (width > 4 && width < SIDEBAR_WIDTH.min - 4) {
      snapTimer.current = setTimeout(() => sidebarRef.current?.collapse(), 160)
    }
  }

  return (
    <>
      <ChatShellContext.Provider
        value={{
          openConversations: () => setMobileListOpen(true),
          sidebarCollapsed,
          expandSidebar,
        }}
      >
        <>
          <ResizablePanelGroup orientation="horizontal" className="h-full w-full">
            {/* 左：会话列表（拖右缘改宽度）。面板自身不滚动 —— 滚动交给列表，否则会出现第二条滚动条 */}
            {isMobile ? null : (
              <>
                <ResizablePanel
                  panelRef={sidebarRef}
                  collapsible
                  collapsedSize={0}
                  defaultSize={SIDEBAR_WIDTH.default}
                  minSize={SIDEBAR_WIDTH.min}
                  maxSize={SIDEBAR_WIDTH.max}
                  onResize={handleSidebarResize}
                  className="h-full"
                  // 把高度钉死：分栏库给内容层的是 max-height，不是 height；不显式给 100% 时
                  // 内容层可能按内容撑开，内部 overflow-y-auto 就永远不出现滚动条
                  style={{ overflow: 'hidden', height: '100%', minHeight: 0 }}
                >
                  {sidebarCollapsed ? null : (
                    <aside className="flex h-full min-h-0 w-full flex-col gap-2 overflow-hidden bg-surface-3 p-3">
                      {/*
                        顶部：返回 + 品牌 + 收起。**全局顶栏在会话页取消了**（2026-12-03）——
                        回管理台的入口与账号从那条横栏下沉到这一竖栏，换来的是对话区
                        整整多出 48px 竖直空间，也不再"一屏里两条导航"。
                        最左是「← 返回管理台」：**它是回管理分区唯一的常驻入口**。
                        点品牌**不跳转**（`href={null}`）：回管理台走左边那个箭头，
                        再让点 logo 也跳出去就是两个入口做同一件事。
                      */}
                      <div className="flex shrink-0 items-center gap-1">
                        <BackToAdmin className="size-7 shrink-0" />
                        <AppBrand href={null} className="min-w-0 flex-1 px-1" />
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="size-7 shrink-0"
                          onClick={collapseSidebar}
                          title="收起会话栏"
                          aria-label="收起会话栏"
                        >
                          <PanelLeftCloseIcon className="size-3.5" />
                        </Button>
                      </div>

                      {/*
                        主操作：**新建会话**。侧栏里只该有这一个实心按钮 ——
                        「新建工作区」是低频配置动作，收到下面分组标题右侧的图标里
                        （原先反过来：低频的占着实心按钮，最高频的新建会话藏在每个工作区的 hover「+」里）。
                      */}
                      <Button
                        size="sm"
                        className="w-full shrink-0 justify-center gap-1.5"
                        nativeButton={false}
                        render={
                          <Link href={newConversationPath()}>
                            <PlusIcon className="size-3.5" />
                            新建会话
                          </Link>
                        }
                      />

                      {/* 分组标题行：新建工作区 / 刷新两个图标入口 */}
                      <div className="flex shrink-0 items-center gap-0.5 pl-1">
                        <span className="min-w-0 flex-1 text-[11px] font-medium text-muted-foreground">
                          工作区
                        </span>
                        <IconText
                          icon={<FolderPlusIcon />}
                          size="small"
                          tooltip="新建工作区"
                          aria-label="新建工作区"
                          className="size-6 shrink-0 justify-center rounded-md text-muted-foreground hover:bg-surface-2 hover:text-foreground"
                          onClick={() => setCreateWorkspaceOpen(true)}
                        />
                        <IconText
                          icon={<RefreshCwIcon />}
                          size="small"
                          tooltip="刷新会话列表"
                          aria-label="刷新会话列表"
                          className="size-6 shrink-0 justify-center rounded-md text-muted-foreground hover:bg-surface-2 hover:text-foreground"
                          onClick={() => void conversationsQuery.refetch()}
                        />
                      </div>

                      {/* 列表不画外框也不画行分隔线：选中 / 悬停用底色区分，分隔交给中间那根分隔条 */}
                      <div
                        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
                        onScroll={handleListScroll}
                      >
                        <ConversationGroupList
                          variant="sidebar"
                          groups={groups}
                          collapsed={collapsed}
                          onToggleGroup={toggleGroup}
                          pathname={pathname}
                          me={me}
                          list={{
                            count: items.length,
                            isLoading: conversationsQuery.isLoading,
                            hasNextPage: conversationsQuery.hasNextPage,
                            isFetchingNextPage: conversationsQuery.isFetchingNextPage,
                            onLoadMore: () => void conversationsQuery.fetchNextPage(),
                          }}
                          onRename={(target) => {
                            renameForm.reset({ title: target.title })
                            renameDialog.open(target)
                          }}
                          onDelete={(target) => removeDialog.open(target)}
                          onCreateInWorkspace={(workspaceId) =>
                            createInWorkspace.mutate(workspaceId)
                          }
                          onDeleteWorkspace={async (workspaceId) => {
                            await removeWorkspace.mutateAsync(workspaceId)
                          }}
                          deleteWorkspacePending={removeWorkspace.isPending}
                        />
                      </div>
                      {isNewRoute || isRoot ? (
                        <p className="shrink-0 px-1 text-[11px] text-muted-foreground">
                          新会话：发出第一条消息后自动建立
                        </p>
                      ) : null}

                      {/* 底部：账号 + 主题。原来在顶栏右上角，跟着顶栏一起下沉到这里 */}
                      <div className="flex shrink-0 items-center gap-1 border-t border-border/60 pt-2">
                        <AccountMenu className="min-w-0 flex-1" />
                        <ThemeToggle />
                      </div>
                    </aside>
                  )}
                </ResizablePanel>

                {/* 分隔条：1px 发丝线，左右各 2px 的命中区（悬停 / 拖动时高亮，键盘也能调） */}
                <ResizableHandle className="bg-border transition-colors data-[separator=hover]:bg-primary/40 data-[separator=active]:bg-primary" />
              </>
            )}

            {/* 右：对话区（由具体路由渲染：新会话 / 某个会话） */}
            <ResizablePanel minSize="40%" className="h-full" style={{ overflow: 'hidden' }}>
              {/*
                **这一层不再加内边距**：右栏改成一列通顶白底（`p-4` 会在它上下右都留一圈灰边，
                实测截图就是那圈"间距"）。内边距下沉到会话页的左栏自己身上（见 `chat-conversation`），
                于是右栏可以贴到窗口的上 / 右 / 下边缘。
                「展开会话栏」按钮不再浮在这里：它回到了 56px 导轨的第一格（见上面的 `nav`），
                所以这里也不用再给浮按钮让位（原来的 `pl-11` 一起去掉了）。
              */}
              <section className="flex h-full min-w-0 flex-col">{children}</section>
            </ResizablePanel>
          </ResizablePanelGroup>

          {/* 手机端会话列表：独立布局没有管理台侧栏，必须给一个入口 */}
          {isMobile ? (
            <>
              <Sheet open={mobileListOpen} onOpenChange={setMobileListOpen}>
                {/* `gap-0`：SheetContent 默认 `gap-4`，而这里标题栏自己带 `border-b` ——
                    保留默认间距会在发丝线和第一行内容之间多出一条 16px 的空档。抽屉只在
                    手机上渲染，桌面侧栏是另一棵树，不受影响 */}
                <SheetContent side="left" className="flex w-[86vw] max-w-sm flex-col gap-0 p-0">
                  {/*
                    标题栏**不用 `SheetHeader`**：它自带 `sticky z-20`，而 Sheet 的关闭键
                    是 `z-auto` 的绝对定位元素 —— 标题栏的底色会盖住右上角那颗 X，点不到。
                    抽屉本来就只有"点遮罩 / 点会话"两条出路，关闭键再不可见就真的像卡住了。
                    这里用普通 div 复刻同样的视觉（44px 高、发丝线、左右 16px）。
                  */}
                  <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3">
                    <BackToAdmin
                      className="size-8 shrink-0"
                      onNavigate={() => setMobileListOpen(false)}
                    />
                    <AppBrand href={null} showName={false} />
                    <SheetTitle>会话列表</SheetTitle>
                  </div>
                  <div className="flex min-h-0 flex-1 flex-col gap-2 p-3">
                    {/* 手机上没有顶栏也没有左栏：返回入口在标题栏最左，账号与主题在抽屉底部 */}
                    {/*
                      入口行：新建会话（主）/ 新建工作区 / 刷新。
                      为什么「新建工作区」必须在抽屉里：工作区是会话的容器，而手机上原先只有
                      平铺列表 —— 桌面能建工作区、能进某个工作区建会话，手机上两件事都做不到
                      （用户报的「没有工作区」就是这个）。三个入口并排是为了不再多占一行高度。
                    */}
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        className="h-8 min-w-0 flex-1 gap-1.5"
                        nativeButton={false}
                        render={
                          <Link
                            href={newConversationPath()}
                            onClick={() => setMobileListOpen(false)}
                          >
                            <PlusIcon className="size-3.5" />
                            新建会话
                          </Link>
                        }
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 shrink-0 gap-1.5"
                        onClick={() => setCreateWorkspaceOpen(true)}
                      >
                        <FolderPlusIcon className="size-3.5" />
                        新建工作区
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="size-8 shrink-0"
                        aria-label="刷新会话列表"
                        title="刷新会话列表"
                        onClick={() => void conversationsQuery.refetch()}
                      >
                        <RefreshCwIcon className="size-4 text-muted-foreground" />
                      </Button>
                    </div>
                    {/*
                      列表主体与桌面侧栏**同一个组件**（`conversation-list.tsx`）：
                      分组 / 折叠 / 组内「+」建会话 / 删除工作区 / 分页 / 行菜单全共用，
                      抽屉只换行排布与常显菜单（`variant="drawer"`）。
                    */}
                    <div
                      className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
                      onScroll={handleListScroll}
                    >
                      <ConversationGroupList
                        variant="drawer"
                        groups={groups}
                        collapsed={collapsed}
                        onToggleGroup={toggleGroup}
                        pathname={pathname}
                        me={me}
                        list={{
                          count: items.length,
                          isLoading: conversationsQuery.isLoading,
                          hasNextPage: conversationsQuery.hasNextPage,
                          isFetchingNextPage: conversationsQuery.isFetchingNextPage,
                          onLoadMore: () => void conversationsQuery.fetchNextPage(),
                        }}
                        onNavigate={() => setMobileListOpen(false)}
                        onRename={(target) => {
                          renameForm.reset({ title: target.title })
                          renameDialog.open(target)
                        }}
                        onDelete={(target) => removeDialog.open(target)}
                        onCreateInWorkspace={(workspaceId) =>
                          createInWorkspace.mutate(workspaceId, {
                            onSuccess: () => setMobileListOpen(false),
                          })
                        }
                        onDeleteWorkspace={async (workspaceId) => {
                          await removeWorkspace.mutateAsync(workspaceId)
                        }}
                        deleteWorkspacePending={removeWorkspace.isPending}
                      />
                    </div>
                    {/* 抽屉底部：账号与主题（手机上顶栏已取消，这里是唯一入口） */}
                    <div className="flex shrink-0 items-center gap-1 border-t border-border pt-2">
                      <AccountMenu className="min-w-0 flex-1" />
                      <ThemeToggle />
                    </div>
                  </div>
                </SheetContent>
              </Sheet>
            </>
          ) : null}

          {/* 重命名弹窗：**不能放进 PanelGroup 里**（分栏库只认 Panel / Separator 作为直接子节点），
          挂在组外面最稳（弹窗本身是 portal，位置不影响视觉） */}
          <ModalForm
            title="重命名会话"
            open={renameDialog.isOpen}
            form={renameForm}
            values={renameDialog.data}
            items={[
              {
                name: 'title',
                label: '会话名',
                hint: '首轮结束后会自动起一个名字；你改过之后就不会再被自动改名覆盖',
                required: true,
              },
            ]}
            onCancel={renameDialog.close}
          />

          {/* 删除会话：二次确认，明确说明是软删除（记录保留、可审计） */}
          <Dialog open={removeDialog.isOpen} onOpenChange={(open) => !open && removeDialog.close()}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>
                  删除会话「{removeDialog.data?.title || removeDialog.data?.id}」？
                </DialogTitle>
              </DialogHeader>
              <p className="text-sm text-muted-foreground">
                会话会从列表里删除（软删除），它名下的子会话一并移除；运行记录与时间线**保留**，审计页仍可查。
                该操作不可从界面撤销。
              </p>
              <DialogFooter>
                <Button variant="outline" onClick={removeDialog.close}>
                  取消
                </Button>
                <Button
                  variant="destructive"
                  disabled={removeMutation.isPending}
                  onClick={() => {
                    const target = removeDialog.data
                    if (!target) return
                    void removeMutation.mutateAsync(target.id)
                  }}
                >
                  确认删除
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      </ChatShellContext.Provider>
      <CreateWorkspaceDialog
        open={createWorkspaceOpen}
        onOpenChange={setCreateWorkspaceOpen}
        onCreated={() => queryClient.invalidateQueries({ queryKey: ['workspaces'] })}
      />
    </>
  )
}
