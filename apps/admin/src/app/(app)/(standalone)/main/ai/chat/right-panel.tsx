'use client'

import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { UIMessage } from 'ai'
import type { AgentFileNode, AgentRunDetailModel, AiSkillModel } from '@repo/shared'
import { Badge, Button, cn, IconText, Markdown, toastError, toastSuccess } from '@repo/ui'
import {
  ChevronLeftIcon,
  CopyIcon,
  EyeIcon,
  ListTodoIcon,
  ScrollTextIcon,
  SparklesIcon,
} from 'lucide-react'
import type { ServerClient } from './data'
import { loadWholeTimeline } from './data'
import { conversationPlanOf, PlanPanel, type ConversationPlan } from './plan-panel'
import { copyText } from '@/lib/clipboard'
import { activatedSkillsOf } from './skill-activity'
import { SkillPreviewDialog } from './skill-preview-dialog'
import { FilePreviewPane, FilesGroup, useFileExplorer, type ExplorerFile } from './file-explorer'
import { toUIMessages } from './history'
import { subRunName } from './sub-agent-live'
import { statusLabel } from './sub-agent-status'

/** 右栏的入口（`focus` 与初始 view 都用它，避免各处写裸字符串） */
export type RightPanelTab = 'system' | 'skills' | 'plan' | 'files' | 'workspace'

/** 右侧内容区的形态：前三段是会话旁证，`file` 是资源管理器里选中的文件 */
type PanelView = 'system' | 'skills' | 'plan' | 'file'

/** 旧的 tab 值 → 内容形态；`files` / `workspace` 落在资源管理器（没选文件时给空态） */
const VIEW_OF_TAB: Record<RightPanelTab, PanelView> = {
  system: 'system',
  skills: 'skills',
  plan: 'plan',
  files: 'file',
  workspace: 'file',
}

/**
 * 会话页**右栏**：资源管理器 —— **左边导航树，右边内容**（2026-11-29 起）。
 *
 * ## 形态与取舍
 *
 * 三栏按 **1:2:3** 分（会话列表 : 对话 : 右栏），右栏是主角，做成了资源管理器：
 * - 导航顶部是三个**会话旁证**入口（系统指令 / 技能 / 任务），点开在右侧看；
 * - 下面两段**文件分组**直接展开文件树（会话文件 / 工作区），不再各占一个 tab：
 *   挑文件和看文件要在同一屏完成，每换一个文件弹一层窗是"查看器"而不是"资源管理器"；
 * - 点树里的文件，右侧**内嵌预览**（正文分支与预览弹窗共用 `FilePreviewBody`），
 *   下载 / 删除 / 复制/代码切换都在预览顶栏，不挤在树行里。
 *
 * 两段文件树的区别照旧：会话文件（OSS 持久、可删）与工作区文件（临时盘、只读）来源、
 * 生命周期不同，不能混成一棵树（见 `file-explorer.tsx` 顶部说明）。
 *
 * ### 为什么导航宽度固定 264px
 *
 * 右栏宽度由拖动决定（480px ~ 75%），导航是一棵树 —— 树宽随面板等比放大会把
 * 文件名拉成一长条、预览区反而变窄；固定 264px 与左侧会话列表（约 240px）一个量级，
 * 跨栏读起来也更稳。
 *
 * ### 手机 / 窄屏：单栏下钻
 *
 * 右栏在手机上仍是全屏 Sheet，但宽不到「264 + 预览」两栏：<640 时先显示导航，
 * 选中文件 / 旁证后切到内容，内容顶部给「返回列表」。桌面（≥640）两栏同屏。
 *
 * ### 作用域
 *
 * 主区切到某个子 agent 的 tab（`activeRunId`）时，系统指令 / 技能 / 任务换成这个
 * **子助手的事实**；文件树仍是本会话共享的工作区（面板上注明这一点）。
 */
export function ConversationRightPanel({
  client,
  conversationId,
  agentKey,
  messages = [],
  plan = null,
  files = [],
  activeRunId = null,
  defaultTab = 'system',
  focus = null,
}: {
  client: ServerClient
  /** 新会话还没有 id：系统指令仍可看静态定义，文件 / 工作区给空态 */
  conversationId?: string
  agentKey?: string
  /** 会话消息（`useChat` 那份）：技能从 parts 里提取"激活过什么"，实时更新、不额外拉时间线 */
  messages?: UIMessage[]
  /** 这一会话的当前计划（会话页算好；没有任务清单时为 null） */
  plan?: ConversationPlan | null
  /** 会话文件树（`conversation/detail` 的 aiFiles；用户上传 + AI 提交） */
  files?: AgentFileNode[]
  /**
   * 主区当前选中的**子 run id**（`null` = 主会话）：给了就把旁证切到这个子助手的事实。
   *
   * 只传 id 不传对象：右栏自己按 id 查 `run/detail`（React Query 缓存，切来切回不重复打接口）。
   */
  activeRunId?: string | null
  /** 首次挂载停在哪一项（面板此后受控，由用户与 `focus` 驱动） */
  defaultTab?: RightPanelTab
  /**
   * **切内容的请求**（消息里的「查看清单」等用它）。
   *
   * 为什么带 `nonce`：`defaultTab` 只在挂载那一刻生效，面板已经开着时再传一次是没用的；
   * `nonce` 变化才应用一次，用户之后的手动切换不会被抢回去。
   */
  focus?: { tab: RightPanelTab; nonce: number } | null
}) {
  const [view, setView] = useState<PanelView>(VIEW_OF_TAB[focus?.tab ?? defaultTab])
  /** 手机单栏：先看导航，选中后看内容（桌面两栏同屏，这个状态不参与布局） */
  const [mobilePane, setMobilePane] = useState<'nav' | 'content'>('nav')

  /** 响应切内容请求：只有 `nonce` 变化才动手（同一个请求不会反复抢用户的选择） */
  useEffect(() => {
    if (!focus) return
    setView(VIEW_OF_TAB[focus.tab])
    setMobilePane('content')
    // focus 每次渲染都是新对象；只在 nonce 变化时应用一次
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.nonce])

  /** 子助手作用域：主区切到子 tab 时，旁证全部换成这个子 run（null = 主会话） */
  const scope = useSubAgentScope(client, activeRunId)
  const scoped = activeRunId !== null

  /** 当前作用域的消息：技能从它派生（子助手用它自己的时间线，主会话用 `useChat` 那份） */
  const scopedMessages = scoped ? scope.messages : messages
  /** 当前作用域的计划：子 tab 用它自己的清单，主会话用会话页算好的那份 */
  const scopedPlan = scoped ? scope.plan : plan

  /** 导航上的进度（`3/5`）：与正文同一份数据算出来，不会出现"导航说 3、内容说 4" */
  const planProgress = useMemo(() => {
    if (!scopedPlan) return null
    const tasks = scopedPlan.current.plan.tasks
    return { done: tasks.filter((task) => task.status === 'done').length, total: tasks.length }
  }, [scopedPlan])

  /** 当前作用域激活过的技能（消息 parts 派生；调用次数降序） */
  const activatedSkills = useMemo(() => activatedSkillsOf(scopedMessages), [scopedMessages])

  /** 文件资源管理器：两棵树 + 选中文件 + 预览取数（一次取好，导航与预览共用） */
  const explorer = useFileExplorer({ client, conversationId, files })

  const openView = (next: PanelView): void => {
    setView(next)
    setMobilePane('content')
  }
  /** 点树里的文件：选中 + 切到预览（手机上顺带从导航下钻到内容） */
  const openFile = (file: ExplorerFile): void => {
    explorer.select(file)
    openView('file')
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-card">
      {/* 作用域提示：不写清楚，用户会以为右栏还是"这个会话"的信息 */}
      {scoped ? (
        <p className="shrink-0 border-b border-border/60 px-3 py-1.5 text-xs leading-4 text-muted-foreground">
          以下信息属于子助手{' '}
          <span className="font-medium text-foreground">{scope.name || '…'}</span>
          {scope.status && statusLabel[scope.status] ? `（${statusLabel[scope.status]}）` : ''} ·
          切回「主会话」看本会话的信息
        </p>
      ) : null}

      <div className="flex min-h-0 flex-1">
        {/*
          导航：<640 时占满整屏（选中内容后收起，见 `mobilePane`）；
          ≥640 固定 264px（与左侧会话列表同宽），右边一条发丝线与预览分开。
        */}
        <aside
          className={cn(
            'w-full shrink-0 flex-col border-border/60 sm:flex sm:w-[264px] sm:border-r',
            mobilePane === 'content' ? 'hidden' : 'flex',
          )}
        >
          <nav aria-label="会话资源" className="min-h-0 flex-1 overflow-y-auto p-2">
            <NavItem
              icon={<ScrollTextIcon className="size-3.5 shrink-0 text-muted-foreground" />}
              label="系统指令"
              active={view === 'system'}
              onClick={() => openView('system')}
            />
            <NavItem
              icon={<SparklesIcon className="size-3.5 shrink-0 text-muted-foreground" />}
              label="技能"
              count={activatedSkills.length > 0 ? String(activatedSkills.length) : undefined}
              active={view === 'skills'}
              onClick={() => openView('skills')}
            />
            <NavItem
              icon={<ListTodoIcon className="size-3.5 shrink-0 text-muted-foreground" />}
              label="任务"
              count={planProgress ? `${planProgress.done}/${planProgress.total}` : undefined}
              active={view === 'plan'}
              onClick={() => openView('plan')}
            />

            <div className="my-1.5 border-t border-border/60" />

            <FilesGroup explorer={explorer} view="session" title="文件" onSelect={openFile} />
            <FilesGroup explorer={explorer} view="workspace" title="工作区" onSelect={openFile} />

            {scoped ? <SharedWorkspaceNote /> : null}
          </nav>
        </aside>

        {/* 内容：文件预览 / 三段旁证之一 */}
        <section
          className={cn(
            'min-w-0 flex-1 flex-col sm:flex',
            mobilePane === 'nav' ? 'hidden' : 'flex',
          )}
        >
          {/* 手机：内容顶部给「返回列表」（桌面导航与内容同屏，不需要） */}
          <div className="flex shrink-0 items-center border-b border-border/60 px-2 py-1 sm:hidden">
            <Button
              variant="ghost"
              size="sm"
              className="h-8 gap-1 px-2"
              onClick={() => setMobilePane('nav')}
            >
              <ChevronLeftIcon className="size-3.5" />
              返回列表
            </Button>
          </div>

          {view === 'file' ? (
            <FilePreviewPane explorer={explorer} />
          ) : (
            <div className="flex min-h-0 flex-1 flex-col p-3">
              {view === 'system' ? (
                scoped ? (
                  <SubAgentSystemPrompt client={client} scope={scope} />
                ) : (
                  <SystemPromptPanel
                    client={client}
                    conversationId={conversationId}
                    agentKey={agentKey}
                  />
                )
              ) : view === 'skills' ? (
                scoped && scope.loading ? (
                  <ScopeLoading />
                ) : scoped && scope.error ? (
                  <ScopeError error={scope.error} />
                ) : (
                  <ActivatedSkillsPanel
                    client={client}
                    conversationId={scoped ? (scope.conversationId ?? undefined) : conversationId}
                    activated={activatedSkills}
                  />
                )
              ) : scoped ? (
                <SubAgentPlanPanel scope={scope} />
              ) : (
                <PlanRunsPanel plan={plan} />
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}

/** 导航里的一项旁证入口（系统指令 / 技能 / 任务） */
function NavItem({
  icon,
  label,
  count,
  active,
  onClick,
}: {
  icon: React.ReactNode
  label: string
  count?: string
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-xs focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none',
        active
          ? 'bg-surface-2 font-medium text-foreground'
          : 'text-foreground/80 hover:bg-surface-2/60',
      )}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count ? (
        <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">{count}</span>
      ) : null}
    </button>
  )
}

/** 子助手作用域下的一句说明：文件分组列的是**本会话**共享的工作区（写清楚主语） */
function SharedWorkspaceNote() {
  return (
    <p className="shrink-0 pt-2 text-[11px] leading-4 text-muted-foreground">
      子助手与你共用同一个工作区，这里列的是本会话的文件树。
    </p>
  )
}

/** 子助手作用域的一整包数据（右栏三段旁证都从它取，避免各查一遍） */
interface SubAgentScope {
  /** `run/detail` 还在路上（还没拿到 run，或 run 到了但时间线还没到） */
  loading: boolean
  /** 子会话 id：系统指令 / 技能 tab 按它取数 */
  conversationId: string | null
  /** 子助手名字（`sub:<名字>` 的后半段） */
  name: string
  status: string | null
  /** 主 agent 交给它的任务目标（`request_snapshot.task`） */
  task: string | null
  /** 子 run 的消息（与主区 `SubRunView` **同一个缓存键**，不重复请求） */
  messages: UIMessage[]
  plan: ConversationPlan | null
  /** 旧子 run 的"主 agent 原稿"（不含运行时追加的能力边界段），只在没有快照时用 */
  promptDraft: string | null
  error: string | null
}

/**
 * 按子 run id 取右栏要用的那一份数据。
 *
 * 两跳查询（都不新增接口）：
 * 1. `run/detail`：拿 `conversationId` / `agentKey` / 任务目标 / 原稿；
 * 2. 子 run 的时间线：与主区 `SubRunView` **完全同一个 queryKey 与 queryFn**，
 *    所以切 tab 时两边共享同一份缓存 —— 列表只打一次、渲染两份（一份过程、一份清单）。
 *
 * **运行中轮询时间线**（3s）：清单是 `plan` 事件（每次 `plan-*` 工具调用一条），
 * 它落在**子会话**的时间线里，不经过父会话那条流 —— 不轮询就看不到"边做边变"的进度。
 * 一个子 run 的时间线只有它自己的事件（服务端已按 runId 过滤），代价可控；跑完即停。
 */
function useSubAgentScope(client: ServerClient, activeRunId: string | null): SubAgentScope {
  const runQuery = useQuery({
    queryKey: ['ai', 'run', activeRunId ?? 'none'],
    queryFn: () => client.agent.run.detail({ runId: activeRunId as string }),
    enabled: Boolean(activeRunId),
    // 跑着就每 4s 刷新一次状态（与「运行列表」同一节奏）：终态后停，且时间线轮询随之停
    refetchInterval: (query) => {
      const status = query.state.data?.status
      return status && ['pending', 'running', 'suspended'].includes(String(status)) ? 4_000 : false
    },
  })
  const run = runQuery.data
  /** 子 run 还在跑：清单 / 用量都可能变（终态后停止轮询） */
  const runActive =
    run !== undefined && ['pending', 'running', 'suspended'].includes(String(run.status))

  const timelineQuery = useQuery({
    queryKey: ['ai', 'timeline', run?.conversationId ?? 'none', 'run', run?.id ?? 'none'],
    queryFn: async () => {
      const items = await loadWholeTimeline(client, run!.conversationId, run!.id)
      return toUIMessages(items, [run as AgentRunDetailModel], { onlyRunIds: [run!.id] })
    },
    enabled: Boolean(run),
    refetchInterval: runActive ? 3_000 : false,
  })

  const messages = useMemo(() => timelineQuery.data ?? [], [timelineQuery.data])
  const plan = useMemo(() => conversationPlanOf(messages), [messages])

  return useMemo(() => {
    const snapshot = run?.requestSnapshot as Record<string, unknown> | null | undefined
    const task = typeof snapshot?.task === 'string' ? snapshot.task : null
    const promptDraft = typeof snapshot?.systemPrompt === 'string' ? snapshot.systemPrompt : null
    return {
      loading:
        Boolean(activeRunId) && (runQuery.isLoading || (Boolean(run) && timelineQuery.isLoading)),
      conversationId: run?.conversationId ?? null,
      name: run ? subRunName(run.agentKey) : '',
      status: run?.status ?? null,
      task,
      messages,
      plan,
      promptDraft,
      error:
        runQuery.error instanceof Error
          ? runQuery.error.message
          : timelineQuery.error instanceof Error
            ? timelineQuery.error.message
            : null,
    }
  }, [
    run,
    messages,
    plan,
    runQuery.isLoading,
    runQuery.error,
    timelineQuery.isLoading,
    timelineQuery.error,
    activeRunId,
  ])
}

/** 子助手数据还在路上时的统一占位（别让面板显示成"这个会话没有…"） */
function ScopeLoading() {
  return <p className="text-xs text-muted-foreground">正在准备子助手信息…</p>
}

/** 子助手数据取不到时如实报错（不要静默退化成空态：空态会被读成"它没有这些信息"） */
function ScopeError({ error }: { error: string }) {
  return <p className="text-xs text-destructive">加载失败：{error}</p>
}

/**
 * 子助手的**系统指令** tab：主 agent 现写 + 运行时追加的能力边界（最终文本）。
 *
 * 数据仍走 `POST /agent/instructions`（传**子会话 id**）：主会话与子会话的快照存在同一张时间线表里，
 * 服务端已经按"先快照、后目录"的次序取数 —— 前端不需要知道子助手的 `sub:<名字>` 不在 agent 目录里。
 */
function SubAgentSystemPrompt({ client, scope }: { client: ServerClient; scope: SubAgentScope }) {
  if (scope.loading) return <ScopeLoading />
  if (scope.error) return <ScopeError error={scope.error} />
  return (
    <SystemPromptPanel
      client={client}
      conversationId={scope.conversationId ?? undefined}
      draft={scope.promptDraft}
    />
  )
}

/**
 * 子助手的**任务** tab：任务目标 + 它自己的清单。
 *
 * 「任务目标」放这里而不是塞进技能/文件：它就是"这一轮要它做什么"，和清单是同一件事的两种粒度
 * （目标一句话、清单是它的拆解）。运行中清单可能还没建，先说清"它还没建清单"。
 */
function SubAgentPlanPanel({ scope }: { scope: SubAgentScope }) {
  if (scope.loading) return <ScopeLoading />
  if (scope.error) return <ScopeError error={scope.error} />
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto">
      <section className="shrink-0 rounded-lg border border-border/60 bg-surface-2 px-2.5 py-2">
        <h4 className="text-[11px] font-medium text-muted-foreground">任务目标</h4>
        {/* 任务目标里常出现长路径 / 长 token：390px 下不折行就只能横向滚。
            只在 <lg 允许断词，lg 起 break-normal 还原（桌面换行行为与原来一致） */}
        <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-5 lg:break-normal">
          {scope.task ?? '（没有记录任务目标）'}
        </p>
      </section>
      {scope.plan ? (
        <PlanPanel
          plan={scope.plan.current.plan}
          change={scope.plan.current.change}
          history={scope.plan.history}
        />
      ) : (
        <p className="text-xs text-muted-foreground">
          这个子助手还没有建任务清单 —— 它在过程中调 `plan-create` 后，这里会显示它自己的进度。
        </p>
      )}
    </div>
  )
}

/**
 * 技能 tab：本会话**实际激活过**的技能。
 *
 * 数据来自消息 parts（`skill` 工具的入参），不是另外拉一遍时间线 —— 实时调用一出现，
 * 面板就跟着更新；历史会话也由同一份消息还原出来，不会出现"刷新后列表空了"。
 *
 * 只列激活过的，不列"可用技能"：可用清单有 20 多个（含外部目录），铺在这里是噪音；
 * 用户真正的问题是"它到底读没读我那个技能"。
 *
 * 能关联到库里就补一句 description 与「查看」入口；关联不到（外部 `~/.agents/skills` 的同名技能）
 * 就明确标「库外」—— 不假装它也是我们管理的资产。
 */
function ActivatedSkillsPanel({
  client,
  conversationId,
  activated,
}: {
  client: ServerClient
  conversationId?: string
  activated: readonly { name: string; calls: number }[]
}) {
  const [viewing, setViewing] = useState<string | null>(null)
  const catalogQuery = useQuery({
    queryKey: ['ai', 'skill-catalog'],
    queryFn: () => client.aiSkill.list({ page: 1, size: 100 }),
    // 没有激活技能就不查；面板空态不需要目录
    enabled: activated.length > 0,
  })

  const byKey = useMemo(() => {
    const map = new Map<string, AiSkillModel>()
    for (const skill of catalogQuery.data?.items ?? []) map.set(skill.skillKey, skill)
    return map
  }, [catalogQuery.data])

  if (!conversationId) {
    return (
      <p className="text-xs text-muted-foreground">
        新会话还没有跑过 —— 模型激活技能后，这里会显示它读的是哪个技能。
      </p>
    )
  }

  if (activated.length === 0) {
    return (
      <div className="flex flex-col gap-2 text-xs text-muted-foreground">
        <p>这一会话还没有激活任何技能。</p>
        <p>
          模型按每个技能的 description 自己决定调不调用；想指定就直接说「用
          &lt;技能名&gt;」或「用暴躁老哥的语气」。
        </p>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto">
      <p className="text-[11px] leading-4 text-muted-foreground">
        模型按 description 命中后调用了 `skill`；下面是本会话实际激活过的技能。
      </p>
      {activated.map((skill) => {
        const meta = byKey.get(skill.name)
        return (
          <div
            key={skill.name}
            className="flex flex-col gap-1 rounded-lg border border-border/60 bg-surface-1/40 px-3 py-2"
          >
            <div className="flex items-center gap-1.5">
              <SparklesIcon className="size-3.5 shrink-0 text-brand" />
              <span className="min-w-0 flex-1 truncate font-mono text-xs font-medium">
                {skill.name}
              </span>
              <Badge variant="secondary">{skill.calls} 次</Badge>
              {meta && !meta.enabled ? <Badge variant="outline">已停用</Badge> : null}
              {!meta ? <Badge variant="outline">库外</Badge> : null}
            </div>
            <p className="line-clamp-2 text-[11px] leading-4 text-muted-foreground">
              {meta?.description ?? '不在技能库中（来自外部技能目录，本页面无法管理）'}
            </p>
            {meta ? (
              <Button
                type="button"
                variant="link"
                size="sm"
                // 手机上文字链接只有 16px 高，手指点不中：base 加纵向内边距撑到 28px，
                // lg 起 py-0 还原（桌面这条链接的高度与位置都不变）
                className="h-auto w-fit gap-1 px-0 py-1.5 text-xs lg:py-0 lg:text-[11px]"
                onClick={() => setViewing(skill.name)}
              >
                查看技能
                <EyeIcon className="size-3" />
              </Button>
            ) : null}
          </div>
        )
      })}

      <SkillPreviewDialog
        open={viewing !== null}
        skillKey={viewing ?? ''}
        onOpenChange={(next) => {
          if (!next) setViewing(null)
        }}
      />
    </div>
  )
}

/**
 * 任务 tab：**这一会话的完整任务清单**（当前计划 + 更早版本折在「变更历史」里）。
 *
 * 数据是会话页算好传进来的（`conversationPlanOf`），**与消息里那张紧凑卡同源** ——
 * 所以"消息说 3/5、这里说 3/5"是结构上的事实，不是两处各算一遍。
 *
 * 为什么要独立成 tab：清单会随每一轮变长（任务 + 备注），铺在消息流里会把正文切成两半；
 * 放这儿可以**边翻对话边对着清单看**，而且不占正文宽度（这正是右栏的用途）。
 * 空态只给一句话：没有计划时不该出现一个"空壳面板"（用户会以为加载失败）。
 */
function PlanRunsPanel({ plan }: { plan: ConversationPlan | null }) {
  if (!plan) {
    return (
      <p className="text-xs text-muted-foreground">
        这一会话还没有任务清单 —— 让它把多步任务列成清单后，这里会显示当前进度与每一项的状态。
      </p>
    )
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <PlanPanel plan={plan.current.plan} change={plan.current.change} history={plan.history} />
    </div>
  )
}

/**
 * 系统指令 tab：**只读**呈现 + 复制。
 *
 * 数据源与页头的说明完全同源（`POST /agent/instructions`）：
 * 有快照就显示快照（会话真正用过的那份），没有就显示当前 agent 的静态定义，并如实标注来源 ——
 * 不把"定义"冒充成"这个会话当时用的那份"。
 *
 * `draft`（子助手专用）：`source='unrecorded'` 时服务端**没有**快照可回 —— 那说明这次子 run
 * 跑在"子会话落快照"之前。此时把 `request_snapshot.systemPrompt`（主 agent 原稿）摆出来并注明
 * **不含运行时追加的能力边界**，比只显示一句"没有记录"有用，也不冒充最终那份。
 */
function SystemPromptPanel({
  client,
  conversationId,
  agentKey,
  draft = null,
}: {
  client: ServerClient
  conversationId?: string
  agentKey?: string
  draft?: string | null
}) {
  const query = useQuery({
    queryKey: ['ai', 'instructions', conversationId ?? 'none', agentKey ?? 'default'],
    queryFn: () =>
      client.agent.instructions({
        ...(conversationId ? { conversationId } : {}),
        ...(agentKey ? { agentKey } : {}),
      }),
  })
  const unrecorded = query.data?.source === 'unrecorded'
  const instructions = unrecorded ? (draft ?? '') : (query.data?.instructions ?? '')

  const copy = async () => {
    try {
      await copyText(instructions)
      toastSuccess('已复制系统指令')
    } catch (error) {
      toastError(error instanceof Error ? error.message : String(error))
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {query.data
            ? `${query.data.name} · ${
                query.data.source === 'conversation'
                  ? '本会话快照（渲染后）'
                  : query.data.source === 'unrecorded'
                    ? '未记录快照 · 主 agent 原稿'
                    : '静态定义（本会话暂无快照）'
              }`
            : '正在加载…'}
        </span>
        <IconText
          icon={<CopyIcon />}
          size="small"
          type="primary"
          text="复制"
          tooltip="复制系统指令全文"
          aria-label="复制系统指令全文"
          disabled={!instructions}
          onClick={copy}
          // IconText 本体只有文字高（约 16px），触屏很难点中：base 撑到 32px 高；
          // lg 起 min-h-0 还原（inline-flex 原本 min-height 即 0，桌面排版不变）
          className="min-h-8 lg:min-h-0"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-auto rounded-md bg-surface-2 p-2.5">
        {query.isLoading ? (
          <p className="text-xs text-muted-foreground">正在加载系统指令…</p>
        ) : query.isError ? (
          <p className="text-xs text-destructive">
            加载失败：{query.error instanceof Error ? query.error.message : String(query.error)}
          </p>
        ) : unrecorded && !draft ? (
          <p className="text-xs text-muted-foreground">
            这次运行没有留下系统指令快照（早于 2026-11-15 的子助手），主 agent 原稿也没有入库。
          </p>
        ) : (
          <>
            {unrecorded ? (
              <p className="mb-2 rounded-md border border-border/60 px-2 py-1.5 text-[11px] leading-4 text-muted-foreground">
                下面是主 agent 当初写的<b>原稿</b>，不含运行时追加的「能力与边界」段 ——
                它是那次交给子助手的指令的前半部分。
              </p>
            ) : null}
            <Markdown content={instructions} />
          </>
        )}
      </div>
    </div>
  )
}
