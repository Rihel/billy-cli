'use client'

import Link from 'next/link'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useChat } from '@ai-sdk/react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  isTextUIPart,
  parseJsonEventStream,
  readUIMessageStream,
  uiMessageChunkSchema,
  type UIMessage,
  type UIMessageChunk,
} from 'ai'
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DictSelect,
  IconText,
  PromptInputAttachmentsBar,
  SegmentedControl,
  Sheet,
  SheetContent,
  SheetTitle,
  cn,
  toastError,
  toastSuccess,
  useImageLightbox,
  useIsMobile,
} from '@repo/ui'
import type { PromptAttachmentItem } from '@repo/ui'
// 可拖动分栏：`components/ui/*` 属重型基础组件，走子路径按需引入（不进 barrel，带扩展名）
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@repo/ui/components/ui/resizable.tsx'
// ai-elements 组件**走子路径**（不进 barrel：体积大、按需引入，见 docs/design/ai-agent.md §1）
import {
  Conversation,
  ConversationAutoScroll,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from '@repo/ui/components/ai-elements/conversation.tsx'
import {
  PromptInput,
  PromptInputAttachmentButton,
  PromptInputBody,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTools,
  PromptInputProvider,
  usePromptInputController,
} from '@repo/ui/components/ai-elements/prompt-input.tsx'
import {
  BotIcon,
  CopyIcon,
  GaugeIcon,
  MessagesSquareIcon,
  PanelLeftOpenIcon,
  PanelRightIcon,
  PlusIcon,
  ScrollTextIcon,
  TerminalSquareIcon,
  Trash2Icon,
} from 'lucide-react'
import { AccountMenu } from '@/components/AppNav'
import { useServerClient } from '@/lib/server-client'
import { AppName } from '@/lib/constants'
import { useChatShell } from './chat-shell-context'
import { SkillSlashInput, SkillTags } from './skill-slash-input'
import { markAdoptedConversation, newConversationPath, NEW_CONVERSATION_SLUG } from './routes'
import { ModelPicker } from './model-picker'
import { BackToAdmin } from './back-to-admin'
import { ChatMessage } from './message-row'
import { groupChatTurns } from './chat-turns'
import { TurnNavigator } from './turn-navigator'
import {
  useActiveSubAgentName,
  useChatMessages,
  useChatSessionStore,
  useSettledSubAgentRunIds,
} from './chat-session'
import { ChatTransport } from './chat-transport'
import { mergeAssistantMessage, submitResumeRequest, useRunRecovery } from './run-recovery'
import { toUIMessages } from './history'
import { conversationPlanOfPlans } from './plan-panel'
import { ConversationRightPanel, ScopedSystemPrompt, type RightPanelTab } from './right-panel'
import { MAIN_SESSION_TAB, SessionTabs, runsQueryKey } from './session-tabs'
import { RunActivity } from './run-activity'
import { PlanSummaryCard } from './plan-summary-card'
import { QuestionCard, type AnswerQuestionsInput, type SuspendedPartData } from './question-card'
import { copyText } from '@/lib/clipboard'
import { durationText, parseChatError, usageSpeedText } from './format'
import { UsageLine } from './usage-line'
import { conversationPath, isNewConversation } from './routes'
import { ATTACHMENT_ACCEPT, formatFileSize } from './attachment-utils'
import { createLongTextFile, LONG_TEXT_PASTE_MIN_CHARS, splitLongText } from './long-text'
import { rejectedText, scanFiles, useAttachmentsUpload } from './use-attachments-upload'
import { currentModelModalities, useAvailableModels } from './use-available-models'
import type { AgentRunQueueItemModel, ChatAttachmentModel } from '@repo/shared'
import {
  CHAT_ATTACHMENT_MAX_BYTES,
  CHAT_ATTACHMENT_MAX_COUNT,
  CHAT_ATTACHMENT_TEXT_INLINE_LIMIT,
  ChatAttachmentSchema,
} from '@repo/shared'
import { z } from 'zod'
import { currentTurnUsage, loadWholeRuns, loadWholeTimeline, sessionUsageOf } from './data'
import { markSuspendedAnswered, pinResumeMessageId } from './resume-answer'

/** 停止后恢复链路的冷却窗口（等 runner 把 run 落成 canceled） */
const STOP_RECOVERY_COOLDOWN_MS = 1_500

/** 附件上限的展示文案（与 `AgentChatSchema` 的常量同源，改一处就够） */
const ATTACHMENT_LIMIT_TEXT = `单个附件不超过 ${formatFileSize(CHAT_ATTACHMENT_MAX_BYTES)}`

/**
 * 从 `sendMessage` 传来的 `requestMetadata` 里取出附件元数据。
 *
 * 用 zod **真校验**而不是 `as` 断言：这份数据会被直接塞进请求体 ——
 * 形状不认识（或某一条不合格）就当作没有附件，而不是把半成品发给服务端。
 * `metadata` 是跨层的弱约定（类型系统管不到），所以这里必须自己把住。
 */
const attachmentMetadataOf = (metadata: unknown): ChatAttachmentModel[] => {
  if (!metadata || typeof metadata !== 'object') return []
  const parsed = z
    .array(ChatAttachmentSchema)
    .max(CHAT_ATTACHMENT_MAX_COUNT)
    .safeParse((metadata as { attachments?: unknown }).attachments)
  return parsed.success ? parsed.data : []
}

/**
 * 右栏开关的持久化 key：换会话 / 刷新都记住上次的选择。
 *
 * 为什么存在浏览器而不是每个会话一份：右栏是"看提示词 / 清单 / 文件"的工具，
 * 打开了就该一直开着；而且新会话首轮发出后地址会 `replace`（组件重挂载），
 * 状态放内存里会被这一次重挂载清掉。
 */
/** 右栏开合的记忆 key 前缀：**按会话**分开记（新会话没有 key = 默认关，不被别的会话带开） */
const PANEL_OPEN_STORAGE_KEY = 'ai-chat-right-panel-open'
const panelStorageKey = (conversationId: string): string =>
  `${PANEL_OPEN_STORAGE_KEY}:${conversationId}`

/**
 * 右栏宽度：**55%**（对话区 45%）。
 *
 * 2026-12-03 从 60% 收回来一档：右栏是资源管理器，但它放的是"旁证"（技能 / 任务 / 文件），
 * 而设计语言 §3 定的是**会话页主内容 = 对话流与输入框**。原先 40:60 让次内容比主内容宽 1.5 倍，
 * 对话正文被压到 500px 上下（一屏只能看二十来个字），这是"挤"的主要来源。
 * 最小 480px 保证「264px 导航 + 216px 预览」两栏都还站得住。
 */
const PANEL_WIDTH = { default: '55%', min: 480, max: '75%' } as const

/**
 * 选中的模型按会话记在浏览器里（`ai-chat-model:<会话 id>`，新会话用 `new` 这一段）。
 *
 * 为什么不能只放组件 state（**实测踩过**）：新会话首轮发出后，地址从 `new` replace 成真实 id，
 * 这一次跳转会**重挂载整棵对话区** —— Next 在动态段换参数时要重新取 RSC，页面被卸载再挂回来
 * （对着 DOM 实测：textarea 元素被换掉、`loading` 又变回 true）。而 `runs` 里那一轮的 `model`
 * 仍是选中的那个：数据没错，**只有界面被重置**，于是表现成"选了非默认模型，一发消息就回到默认"。
 * 存进浏览器，重挂载 / 刷新 / 从侧栏点回来都不会丢。
 *
 * 两条口径：
 * - `new` 那一份是"下一个新会话的待用选择" —— 新建会话沿用上次选的模型；
 * - 模型被删 / 停用后由组件里的 effect 归零（见"存的选择已不在清单里"那段）。
 */
const MODEL_STORAGE_PREFIX = 'ai-chat-model'
const modelStorageKey = (conversationId: string): string =>
  `${MODEL_STORAGE_PREFIX}:${conversationId}`

/**
 * 一个会话的对话区（`/main/ai/chat/[conversationId]` 渲染它）。
 *
 * 三条数据链路（各管一段，互不冒充）：
 * 1. **流**（`useChat` + `/agent/chat/stream`）：文本 / 推理 / 工具入参出参 / 步骤 / 子助手明细，
 *    边跑边显示；断线（刷新 / 切换网络）由恢复链路接回（快照 + sinceRev，不整轮重放）；
 * 2. **库**（`/agent/timeline/list` + `/agent/run/list`）：刷新后重建历史；子助手的完整过程按需拉取；
 * 3. **身份**（流里的第一个 `data-run` 块）：拿到本轮 `runId` —— **停止与重连都只认它**。
 *
 * 两个必须记住的坑（与设计文档 §5.6 一致）：
 * - `useChat().stop()` 只断开本地连接，**不会取消服务端生成** → 停止必须再调 `/agent/run/stop`；
 * - 服务端错误默认不下发细节 → 这里用 `onError` 把真实原因显示给用户。
 *
 * 路由化之后的新口径（"每个会话一个地址"）：
 * - `conversationId` 由**路由参数**给出（`new` = 还没建会话）；
 * - 新会话首轮发出后，流里的 `data-run` 带回真实会话 id → `router.replace` 换成真实地址；
 *   页面层的 key 把 `new → 真实 id` 视为同一次会话（不重挂载），并让 `useChat` 的实例 id
 *   在组件生命周期内稳定，正在流的这一轮不中断；
 * - 切换会话 = 换地址：页面 key 递增、整棵对话区重挂载，历史由 `useEffect` 从库里重建。
 */
export function ChatConversation({ conversationId }: { conversationId: string }) {
  const client = useServerClient()
  const router = useRouter()
  const queryClient = useQueryClient()
  const isNew = isNewConversation(conversationId)

  const [modelId, setModelId] = useState<string>()
  /**
   * 本会话的**文件权限**（沙箱内的只读 / 可写）。
   *
   * 它决定不了"要不要沙箱"——那是部署配置；会话页只让用户在沙箱里选能不能写工作区。
   */
  const [fileAccess, setFileAccess] = useState<'read-only' | 'workspace-write'>('workspace-write')
  /** 选模型：写进浏览器，别只留在 state 里（见 `MODEL_STORAGE_PREFIX` 的说明） */
  const chooseModel = (next: string) => {
    setModelId(next)
    window.localStorage.setItem(modelStorageKey(conversationId), next)
  }
  /** 附件的上传通道（预签名直传对象存储）：点提交时先把文件传完，再带着 key 发这一轮 */
  const attachmentUpload = useAttachmentsUpload()
  /**
   * 附件大图查看器（图片可缩放拖动，其它文件按类型预览）。
   *
   * **页面级只挂一个**：待发附件与每条消息的附件都往它里面送"这次要看的那一组"，
   * 于是不用给每个附件条各配一份查看器状态。
   */
  const lightbox = useImageLightbox()

  /** 点附件里的图片：把这一组交给查看器（图片走缩放看图，其它走文件预览） */
  const previewAttachments = (items: readonly PromptAttachmentItem[], index: number) => {
    lightbox.open(
      items.map((item) => ({
        id: item.key,
        src: item.previewUrl ?? '',
        alt: item.filename,
        filename: item.filename,
        mediaType: item.mediaType,
        ...(item.bytes === undefined ? {} : { bytes: item.bytes }),
      })),
      index,
    )
  }
  const availableModels = useAvailableModels(modelId)
  /**
   * 本轮用的模型的**输入模态**（`null` = 未声明）。
   *
   * 与顶部模型选择器共用同一份查询缓存（`useAvailableModels` 的口径只写一次）。
   * 「未声明」（`null`）与「清单还没到手」（`undefined`）都**不禁用**上传：
   * 国内厂商普遍不给模态信息，硬禁用会把真正的视觉模型也误伤。
   */
  const inputModalities = currentModelModalities(availableModels.current)
  const attachmentsAllowed =
    inputModalities === undefined ||
    inputModalities === null ||
    inputModalities.includes('image') ||
    inputModalities.includes('file')
  /** 本轮改选的 agent（会话自带的 agentKey 由详情给出；这里是"覆盖值"，null 表示未覆盖） */
  const [agentKeyOverride, setAgentKeyOverride] = useState<string | null>(null)
  const [runId, setRunId] = useState<string>()
  /**
   * **续跑中**（回答完工具挂起的问题之后，同一轮在服务端继续生成）。
   *
   * 为什么必须单独记：续跑不走 `useChat` 的 `sendMessage`，`status` 会一直停在 `ready` ——
   * 于是"AI 正在处理"的指示消失、输入框的停止按钮也没了，用户看起来像这一轮已经结束。
   * 这个标记让续跑也进入 `streaming` 口径（与普通一轮同一种表现）。
   */
  const [resuming, setResuming] = useState(false)
  /**
   * 本地续跑「在途」的**同步**标记（与 `resuming` 配套）。
   *
   * 为什么不能只靠 `resuming`：state 要等渲染，而服务端一收到 resume 就 `markRunning` ——
   * 这段窗口里 `streaming` 仍是 false，恢复链路的两个入口（`enabled` 自动 start /
   * 详情轮询发现 running）都会以为没人消费这一轮，另开一条 `GET run/stream`；
   * 它会把自己的 clientId 覆盖绑到 Redis 单槽上，随后又被 `stop()` 掉，
   * 续跑事件就全发往死地址（表现是边缘 nginx 60s 后回 504 HTML）。
   */
  const resumeInFlightRef = useRef(false)
  const isResumeInFlight = useCallback(() => resumeInFlightRef.current, [])
  /**
   * 用户点了停止、停止请求还在途。
   *
   * 为什么必须挡住恢复链路：本地流一断，恢复链路就认为「没人消费这一轮」，
   * 会在服务端真正停掉之前把流接回来，界面又亮成「正在思考」（issue 7）。
   * 与 `resuming` 一样，除 state 外还要有同步 ref：`enabled` 要等渲染。
   */
  const [stopping, setStopping] = useState(false)
  const stoppingRef = useRef(false)
  /** 停止后给服务端一点收尾时间：立即放开恢复会读到还没落库的 running，界面又亮起来 */
  const stopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (stopTimerRef.current) clearTimeout(stopTimerRef.current)
    },
    [],
  )
  const [errorText, setErrorText] = useState<string>()
  /** 会话忙时这条消息被排队（服务端回一帧 `data-queue`）：提示用户"轮到时会自动继续" */
  const [queueNotice, setQueueNotice] = useState<string>()
  const [editingQueue, setEditingQueue] = useState<AgentRunQueueItemModel | null>(null)
  const [loading, setLoading] = useState(!isNew)
  /** 右栏（技能 / 任务 / 文件）是否显示；真实值由挂载后的 effect 从浏览器里读回来 */
  const [panelOpen, setPanelOpen] = useState(false)
  /** 页头「系统指令」弹窗：只想看一眼那次运行到底用了什么提示词，不该为此展开 55% 的右栏 */
  const [systemPromptOpen, setSystemPromptOpen] = useState(false)
  /** 手机端右栏是全屏 Sheet，不和桌面分栏共用 panelOpen（桌面 localStorage 可能为 true） */
  const [mobilePanelOpen, setMobilePanelOpen] = useState(false)
  /**
   * 主区当前选中的 tab：`MAIN_SESSION_TAB` = 主会话，其余是某个子 agent 的 run id。
   *
   * 选中态放在**会话页**而不是 tab 条自己身上：主时间线的子助手卡片要按 run id 切过去，
   * 两边必须共用同一份状态（见 `openSubAgentTab`）；右栏也读它来切作用域
   * （切到子 agent → 任务 / 技能都换成这个子助手的；系统指令在页头弹窗里按同样规则切）。
   * **子助手开跑不自动切** —— 用户可能正在读主时间线，抢视图比"看不到过程"更烦；
   * 正在跑的子 agent 在它自己的 tab 上转圈，看得见但不打扰。
   */
  const [activeSessionTab, setActiveSessionTab] = useState<string>(MAIN_SESSION_TAB)
  /** 子助手卡的「查看过程」入口：切到它自己的 tab（稳定引用，`ChatMessage` 的 memo 才不会失效） */
  const openSubAgentTab = useCallback((runId: string) => setActiveSessionTab(runId), [])
  const isMobile = useIsMobile()
  const shell = useChatShell()

  useEffect(() => {
    setMobilePanelOpen(false)
  }, [conversationId])
  /**
   * **切右栏 tab 的请求**（`null` = 没有请求）。
   *
   * 为什么是"请求 + nonce"而不是"当前 tab"：tab 的最终归属在用户手里，会话页只该**发一次请求**。
   * `nonce` 每次自增，面板只在它变化时响应 —— 于是"同一个请求"不会反复把用户切走的 tab 抢回来。
   *
   * 发起方是消息里紧凑计划卡的「查看清单」（落到「任务」）。它只**请求**，用户随后的手动切换不受影响。
   */
  const [panelFocus, setPanelFocus] = useState<{ tab: RightPanelTab; nonce: number } | null>(null)
  const panelFocusNonce = useRef(0)

  /** 打开右栏并请求切到某个 tab（用户的 tab 选择不会被抢：只有 `nonce` 变化才应用一次） */
  const focusRightPanel = useCallback((tab: RightPanelTab) => {
    panelFocusNonce.current += 1
    setPanelFocus({ tab, nonce: panelFocusNonce.current })
    setPanelOpen(true)
    setMobilePanelOpen(true)
  }, [])
  /**
   * 消息行上的"查看清单"入口：必须是**稳定引用**，否则 `ChatMessage` 的 memo 每帧都会失效
   * （整行重渲染 = 把刚省下的渲染成本又还回去）。
   */
  const openPlanPanel = useCallback(() => focusRightPanel('plan'), [focusRightPanel])
  // 停止按钮要用它；放在 ref 里避免每次拿到 runId 就重建 transport
  const runIdRef = useRef<string | undefined>(undefined)
  /**
   * 当前**真实的**会话 id（新会话在首轮发出前是 `undefined`）。
   *
   * 与路由参数分开：新会话时路由是 `.../new`，而发请求要带的是服务端给的 id（还是 undefined）。
   */
  const activeConversationIdRef = useRef<string | undefined>(isNew ? undefined : conversationId)
  /** 这棵对话区是不是从 `new` 开始的首轮（决定拿到 id 后要不要改地址） */
  const startedAsNewRef = useRef(isNew)
  /** 刚由本轮新建出来的会话 id：历史 effect 不要再把刚流进来的消息清掉 / 开 loading */
  const adoptedConversationRef = useRef<string | undefined>(undefined)
  /**
   * useChat 的实例 id 必须在**组件生命周期内稳定**。
   *
   * 不能直接写 `billy-ai-chat-${conversationId}`：`new → 真实 id` 时它会让 SDK 重建 Chat 状态，
   * 正在流的这一轮就被掐断。真正换会话时页面会用 key 重挂载，这里自然拿到新 id。
   */
  const chatIdRef = useRef(`billy-ai-chat-${conversationId}`)

  const agentsQuery = useQuery({
    queryKey: ['ai', 'agents'],
    queryFn: () => client.agent.list(),
  })
  /** 已有会话的详情（拿 agentKey；顺带让侧栏列表与详情口径一致） */
  const conversationQuery = useQuery({
    queryKey: ['ai', 'conversation', conversationId],
    queryFn: () => client.agent.conversation.detail({ conversationId }),
    enabled: !isNew,
  })
  const queueQuery = useQuery({
    queryKey: ['ai', 'run-queue', conversationId],
    queryFn: () => client.agent.queue.list({ conversationId }),
    enabled: !isNew && conversationQuery.data?.kind !== 'subagent',
    refetchInterval: 3_000,
  })

  const removeQueueItem = async (item: AgentRunQueueItemModel): Promise<void> => {
    try {
      await client.agent.queue.remove({ conversationId, queueId: item.id })
      if (editingQueue?.id === item.id) setEditingQueue(null)
      await queueQuery.refetch()
    } catch (error) {
      toastError(error instanceof Error ? error.message : '删除队列项失败')
    }
  }

  const agentKey = agentKeyOverride ?? conversationQuery.data?.agentKey
  /** 子会话（子 agent = 子会话）：只读展示，不在这里继续对话 */
  const isSubConversation = conversationQuery.data?.kind === 'subagent'
  const rootConversationId = conversationQuery.data?.rootConversationId

  /** 打开已有会话时，文件权限以服务端为准 */
  useEffect(() => {
    const stored = conversationQuery.data?.fileAccess
    if (stored) setFileAccess(stored)
  }, [conversationQuery.data?.fileAccess])

  /**
   * 切换文件权限：已有会话立刻落库（要留审计），新会话先记在 state，随首条消息带过去。
   */
  const chooseFileAccess = (next: string) => {
    const value = next === 'read-only' ? 'read-only' : 'workspace-write'
    setFileAccess(value)
    const target = activeConversationIdRef.current
    if (!target) return
    void client.agent.conversation
      .setFileAccess({ conversationId: target, fileAccess: value })
      .then(() => queryClient.invalidateQueries({ queryKey: ['ai', 'conversation', target] }))
      .catch(() => toastError('切换文件权限失败，请重试'))
  }

  /**
   * transport 要**稳定引用**（每次渲染新建会让 useChat 反复重建内部状态）。
   * 它只依赖 client，会话 id / agentKey 走 ref 取最新值。
   */
  const agentKeyRef = useRef<string | undefined>(undefined)
  const modelIdRef = useRef<string | undefined>(undefined)
  const fileAccessRef = useRef<'read-only' | 'workspace-write'>('workspace-write')
  agentKeyRef.current = agentKey ?? undefined
  modelIdRef.current = modelId
  fileAccessRef.current = fileAccess

  /**
   * 开关状态用 effect 读回（而不是 `useState` 的惰性初值）：SSR 时读不到 localStorage，
   * 惰性初值会让首帧与 SSR 不一致（hydration 报错）；写成 effect，首帧两处都是"关"。
   */
  useEffect(() => {
    const stored = window.localStorage.getItem(panelStorageKey(conversationId))
    // key 存在 = 这个会话里用户自己开合过，按他上次的选择恢复；新会话没有 key，保持关闭
    setPanelOpen(stored === '1')
  }, [conversationId])

  /**
   * 读回这个会话上次选的模型。
   *
   * 用 effect 而不是 `useState` 的惰性初值：SSR 时读不到 localStorage，惰性初值会让首帧
   * 与 SSR 不一致（hydration 报错）；写成 effect，首帧两边都是"服务端默认"，挂载后再纠正 ——
   * 与右栏开关同一套口径。
   */
  useEffect(() => {
    const stored = window.localStorage.getItem(modelStorageKey(conversationId))
    if (stored) setModelId(stored)
  }, [conversationId])

  /**
   * 存的选择已经不在可选清单里（模型被删 / 停用）：归零，交回服务端默认。
   *
   * 不清掉的话，发出去的是一个不存在的 id —— 服务端按"不静默回落"的原则直接报 3402
   * （§4.9.2 第 2 条），用户看到的是"每一轮都发不出去"，还看不出为什么。
   */
  useEffect(() => {
    if (!modelId || availableModels.models.length === 0) return
    if (availableModels.models.some((model) => model.id === modelId)) return
    setModelId(undefined)
    window.localStorage.removeItem(modelStorageKey(conversationId))
  }, [availableModels.models, conversationId, modelId])

  const togglePanel = () => {
    if (isMobile) {
      setMobilePanelOpen((current) => !current)
      return
    }
    const next = !panelOpen
    // 手动开的时候落在默认那一段（技能）：清掉上一次的切换请求，别让焦点粘住
    setPanelFocus(null)
    setPanelOpen(next)
    window.localStorage.setItem(panelStorageKey(conversationId), next ? '1' : '0')
  }

  /** 复制会话 id（会话 id 是要贴给别人的东西：排障时一次贴清楚，比截图靠谱） */
  const copyConversationId = async () => {
    try {
      await copyText(conversationId)
      toastSuccess('已复制会话 id')
    } catch (error) {
      toastError(error instanceof Error ? error.message : String(error))
    }
  }

  const transport = useMemo(
    () =>
      new ChatTransport({
        api: `${client.agent.chatStreamUrl()}?protocol=agui`,
        // 鉴权头与普通请求同一套（未登录返回 {}，后端会回 401）
        headers: async () => client.agent.authHeaders(),
        /**
         * 我们的建流接口收的是**业务入参**（`{ conversationId?, agentKey?, modelId?, message, attachments? }`），
         * 不是 AI SDK 默认的 `{ messages, id, trigger }` —— 在这里做一次转换。
         *
         * 附件为什么从 `requestMetadata` 取、而不是从消息的 file part 里反推：file part 里装的是
         * **预览地址**（本地 blob / 对象存储直链），而服务端要的是**存储 key** ——
         * key 只有上传那一步才知道。所以上传结果随 `sendMessage` 的 metadata 一起过来，
         * 消息本身只负责"界面上长什么样"。
         */
        prepareSendMessagesRequest: ({ messages, requestMetadata }) => {
          const last = messages.at(-1)
          const message = (last?.parts ?? [])
            .filter((part) => isTextUIPart(part))
            .map((part) => part.text)
            .join('\n')
            .trim()
          const attachments = attachmentMetadataOf(requestMetadata)
          return {
            body: {
              // 已有会话就带上；新会话不带（服务端会建一个，并从流里把 id 回给我们）
              ...(activeConversationIdRef.current
                ? { conversationId: activeConversationIdRef.current }
                : {}),
              ...(agentKeyRef.current ? { agentKey: agentKeyRef.current } : {}),
              // 这一轮用哪个模型（后台配过且启用的）：服务端会校验，不可用直接报错，**不静默回落**
              ...(modelIdRef.current ? { modelId: modelIdRef.current } : {}),
              // 会话的文件权限（沙箱内只读 / 可写）；新会话据此建，已有会话顺带同步
              fileAccess: fileAccessRef.current,
              message,
              ...(attachments.length > 0 ? { attachments } : {}),
            },
          }
        },
        /**
         * 断线重连：**一定要指向一个允许 GET 的地址**。
         *
         * AI SDK 的 `reconnectToStream` 固定发 GET，而建流端点是 POST-only ——
         * 这里如果退回建流地址，浏览器就会对 `POST /agent/chat/stream` 发一次 GET，**404**
         * （踩过的坑）。所以用"在当前会话里找进行中那一轮"的端点：
         * 有在跑的流就补发接回，没有就 204，SDK 静默收尾。
         *
         * **必须带上当前会话 id**：不带的话服务端只按登录用户跨会话找最近一条，
         * 切到已跑完的会话 B 时会把会话 A 正在跑的那一轮接进来（串流）。
         * 新会话页还没有真实 id，传占位段 `new` —— 永不匹配任何 run → 204，不接别人的流。
         */
        prepareReconnectToStreamRequest: () => ({
          // sinceRev=0 表示"我什么都没有"：服务端会先给已闭合内容快照，再从最早未闭合 part 接增量
          api: `${client.agent.currentRunStreamUrl(
            0,
            activeConversationIdRef.current ?? NEW_CONVERSATION_SLUG,
          )}&protocol=agui`,
        }),
      }),
    [client],
  )

  /**
   * 会话渲染状态：parts → 渲染单元的增量归约 + 子助手实时数据（见 `chat-session.ts`）。
   *
   * store 由**页面层**（`[conversationId]/page.tsx` 的 `ChatSessionProvider`）创建并下发 ——
   * 不能在本组件里建：Provider 一旦是本组件 `return` 的一部分，组件体里的 `useContext`
   * 永远读不到它（SSR 直接报"会话 store 缺失"，整页退化为客户端渲染）。
   */
  const sessionStore = useChatSessionStore()

  /**
   * 所有 data 块的统一处理（useChat 的实时流与恢复流共用）。
   *
   * 抽出来的理由：恢复流不走 `useChat`，但 `data-run` / 子助手状态 / 标题这些
   * **过程信号**必须走同一套逻辑，否则两条链路会各自漂移。
   */
  const handleDataChunk = useCallback(
    (part: { type: string; id?: string; data?: unknown }): void => {
      /**
       * 实时过程进 store：子助手的状态 / 增量在这里合并成"当前值"。
       *
       * 为什么不在渲染期从 parts 收集：逐帧增量以前会一块一个 part，数万条把页面拖死；
       * 现在增量块在传输层被标成 transient（不落 part），只走这里 —— 数据照样逐块到达，
       * 但一次追加是 O(1)，并且由 store 按 100ms 合并通知，不让每个增量都进 React。
       */
      sessionStore.applyChunk(part as { type: string; id?: string; data?: unknown })
      /**
       * 会话忙时服务端把这条消息**排队**（不再回 3306）：这一帧只用于提示。
       * 真正起跑后服务端会推 `conversation.run.started`，布局层让会话页去接流。
       */
      if (part.type === 'data-queue') {
        const data = part.data as { message?: string }
        setQueueNotice(data.message ?? '上一轮还在跑，这条消息已排队，轮到时会自动继续')
        return
      }
      // 本轮身份：记住 runId 与（新建会话时的）真实会话 id
      if (part.type !== 'data-run') return
      const data = part.data as { runId?: string; conversationId?: string }
      if (data.runId) {
        runIdRef.current = data.runId
        setRunId(data.runId)
      }
      if (data.conversationId && data.conversationId !== activeConversationIdRef.current) {
        activeConversationIdRef.current = data.conversationId
        // 侧栏列表要立刻出现这条新会话（同一个 QueryClient，不用 prop 传递）
        void queryClient.invalidateQueries({ queryKey: ['ai', 'conversations'] })
        if (startedAsNewRef.current) {
          // 先记住"这个 id 是本轮流出来的"：历史 effect 不能把它当成"打开了一个已有会话"
          // 去开 loading / 覆盖消息
          adoptedConversationRef.current = data.conversationId
          /**
           * 模型选择要跟着会话搬家：地址换掉之后对话区会重挂载（见 `MODEL_STORAGE_PREFIX`），
           * 新组件按**真实 id** 读回选择 —— 这里先把 `new` 那一份落到真实 id 上，
           * 否则重挂载后读不到，选择又回到默认。
           */
          const pendingModelId = window.localStorage.getItem(modelStorageKey(conversationId))
          if (pendingModelId) {
            window.localStorage.setItem(modelStorageKey(data.conversationId), pendingModelId)
          }
          // new → 真实 id 是同一次发送：先标记，页面换地址时沿用同一个 store / useChat
          markAdoptedConversation(data.conversationId)
          // 地址换掉但不滚动；正在流的这一轮由 `useChat`（按 id 存的实例）接住，不中断
          router.replace(conversationPath(data.conversationId), { scroll: false })
        }
      }
    },
    [conversationId, queryClient, router, sessionStore, setQueueNotice, setRunId],
  )

  const { messages, sendMessage, status, stop, setMessages, error, clearError } = useChat({
    // 实例 id 整个组件生命周期稳定；换会话由页面 key 重挂载来隔离
    id: chatIdRef.current,
    transport,
    experimental_throttle: 60,
    onData: handleDataChunk,
    /**
     * 错误显示**只取信封里的 `message`**，不把整段 JSON 甩给用户（截图里那串大括号就是它）。
     *
     * 3306（会话忙）额外说明一句：它通常不是"新消息出错"，而是**上一轮还在服务端跑**
     * （页面连接断过 / 刚重启过，前端以为空闲了）—— 告诉用户"等它结束或刷新接回"，
     * 比只显示"请稍候"更能解释他看到的异常。
     */
    onError: (chatError) => {
      const info = parseChatError(chatError)
      setErrorText(
        info.code === 3306
          ? `${info.message}（上一轮可能还在服务端生成：等它结束，或刷新页面接回进度）`
          : info.message,
      )
    },
  })

  /**
   * 断线恢复（手册 §7.2）：**快照 + sinceRev 增量**，不再整轮重放。
   *
   * - 先问 `client.agent.snapshot()`：null = 没有进行中的轮，不点亮"恢复中"；
   * - 快照 parts 作为种子消息，流从 `sinceRev` 开始（不会把快照再发一遍）；
   * - 恢复消息独立活到收尾，再并回 `messages`（§7.3 的顺序问题因此不存在）。
   */
  const [live, setLive] = useState<UIMessage | null>(null)
  const loadRecoverySnapshot = useCallback(
    () => client.agent.snapshot({ conversationId: activeConversationIdRef.current ?? undefined }),
    [client],
  )
  const recoveryStreamUrl = useCallback(
    (sinceRev: number) =>
      `${client.agent.currentRunStreamUrl(
        sinceRev,
        activeConversationIdRef.current ?? NEW_CONVERSATION_SLUG,
      )}&protocol=agui`,
    [client],
  )
  const recoveryHeaders = useCallback(() => client.agent.authHeaders(), [client])
  const onRecoveryRun = useCallback((id: string) => {
    runIdRef.current = id
    setRunId(id)
  }, [])
  // 本地发送 / 续跑问答期间不启动恢复：这两条链路自己就在消费流
  const localStreaming = status === 'streaming' || status === 'submitted'
  const recovery = useRunRecovery({
    enabled: !isNew && !localStreaming && !resuming && !stopping,
    // 本地续跑 / 停止在途时恢复链路必须让路（ref 同步生效，state 可能还没渲染）
    isBlocked: () => isResumeInFlight() || stoppingRef.current,
    reloadKey: conversationId,
    loadSnapshot: loadRecoverySnapshot,
    streamUrl: recoveryStreamUrl,
    headers: recoveryHeaders,
    onMessage: setLive,
    onChunk: (chunk) => handleDataChunk(chunk as { type: string; id?: string; data?: unknown }),
    onRun: onRecoveryRun,
    onError: (recoveryError) =>
      setErrorText(recoveryError instanceof Error ? recoveryError.message : String(recoveryError)),
  })
  const { active: recoveryActive, start: startRecovery, stop: stopRecovery } = recovery
  /** "在跑"= 本地流 / 问题续跑 / 断线恢复，三处都要并入（否则输入框会显示"发送"） */
  const busy = resuming || recoveryActive
  const streaming = localStreaming || busy

  /**
   * 视图消息：恢复中的那条**同 id 原位替换**，没有才追加。
   *
   * 不能"先删同 id 再追加到末尾"：那会在恢复结束后让 AI 回答跑到下一条用户消息后面
   * （`[user1, user2, AI]`，手册 §7.3）。
   */
  const viewMessages = useMemo<UIMessage[]>(() => {
    if (!live) return messages
    const at = messages.findIndex((message) => message.id === live.id)
    if (at < 0) return [...messages, live]
    const next = messages.slice()
    next[at] = live
    return next
  }, [live, messages])

  /**
   * 最后一条**用户**消息的 id：交给 `ConversationAutoScroll` 当触发值。
   *
   * 用户发新消息 → 强制回到底部（哪怕当时正在上翻历史）；
   * 流式增量不会改这个 id，所以 AI 输出时不会抢视图。
   */
  const lastUserMessageId = useMemo(() => {
    for (let index = viewMessages.length - 1; index >= 0; index -= 1) {
      const message = viewMessages[index]
      if (message.role === 'user') return message.id
    }
    return null
  }, [viewMessages])

  /**
   * 恢复结束（active true → false）立即并回 `messages`，再清 live。
   *
   * 此刻用户还发不出下一条（输入框是"停止"），所以顺序天然正确 ——
   * 这也是 §7.3 那个 `[user, user, AI]` 的修法。
   */
  useEffect(() => {
    if (recoveryActive || !live) return
    setMessages((current) => mergeAssistantMessage(current, live))
    setLive(null)
  }, [live, recoveryActive, setMessages])

  /**
   * useChat 的 messages → 会话渲染状态（增量归约）。
   *
   * 只处理"新增的 part"与"尾部被就地更新的那一个"：流式文本 / 工具结果都是原位更新，
   * 所以这一步的成本与"这一帧新增了多少内容"成正比，而不是与整条消息的长度成正比。
   */
  useEffect(() => {
    sessionStore.sync(viewMessages)
  }, [sessionStore, viewMessages])

  // 接回流（排队消息 / 唤醒 run 起跑）：一旦重新进入流式，排队提示就该消失
  useEffect(() => {
    if (streaming) setQueueNotice(undefined)
  }, [streaming])

  /**
   * 开跑不再需要手动刷会话列表：侧栏的运行态改由服务端事件驱动
   * （`conversation.run.changed` → `layout.tsx` 的 `useStream`）。
   *
   * 原来的「`status` 变 streaming 就失效一次 `['ai','conversations']`」只是给**条件轮询**
   * 点火用的补丁（列表仅在缓存里已有 `running` 时才轮询，自己不启动）。轮询去掉后，
   * 这个补丁连同「`submitted` 抢跑」的时序坑一起消失。
   */

  /**
   * 服务端还在跑、但本地流已经断了（典型：回答挂起问题后续跑流断开 / 页面被切走又回来）
   * 时，DB 的 `running` 才是事实。这里轮询详情，发现 running 就让恢复链路先取快照、
   * 再从 `sinceRev` 接增量；恢复期间 `busy` 会把运行指示 / 停止按钮顶起来。
   */
  const activeRunQuery = useQuery({
    queryKey: ['ai', 'active-run', conversationId],
    queryFn: () => client.agent.conversation.detail({ conversationId }),
    enabled: !isNew && !streaming,
    refetchInterval: (query) => (query.state.data?.running ? 2000 : false),
  })
  useEffect(() => {
    if (isNew || streaming || !activeRunQuery.data?.running) return
    if (recoveryActive) return
    // 本地续跑在途（ref 同步生效，`resuming` 可能还没渲染）：不能再开一条恢复流
    if (resumeInFlightRef.current) return
    // 排队 / 唤醒轮起跑：没有本地流，交给恢复链路（它会先取快照）
    startRecovery()
  }, [activeRunQuery.data?.running, isNew, recoveryActive, startRecovery, streaming])

  /**
   * 渲染用的消息列表（归约后的单元）：组件只吃这一份，不再回头扫 parts。
   *
   * 主区顶部的子 agent tab 条（`SessionTabs`）**不从这里拿数据**：它自己订阅
   * `useLiveSubAgents()`，实时增量只让那个子树更新，主时间线不跟着重渲染。
   */
  const messageStates = useChatMessages()

  /**
   * 按用户消息切轮次：一轮 = 一条用户消息 + 它后面的回答。
   *
   * 轮次是右侧指示器的锚点（`turn-navigator.tsx`）：一个 DOM 容器 = 一根 mark，
   * 点击 mark 滚到这个容器。用户气泡本身**不再吸顶**（2026-11-30 起），
   * 位置感交给指示器 —— 吸顶会遮住正在读的回答，长会话里更明显。
   */
  const turns = useMemo(() => groupChatTurns(messageStates), [messageStates])

  /**
   * **整个会话的当前计划**（右栏「任务」tab 的数据）。
   *
   * 与消息里那张紧凑卡**同一份收集逻辑**（`conversationPlanOf` 内部就是逐消息调 `collectMessagePlan`），
   * 所以两处显示的进度永远一致；这里只是把范围从"一条消息"放大到"整会话"，
   * 因为规划工具可能在任意一轮被调用（第一轮建清单、第五轮改顺序）。
   */
  const conversationPlan = useMemo(
    () => conversationPlanOfPlans(messageStates.map((state) => state.plan)),
    [messageStates],
  )

  /**
   * 当前**还没回答**的问题卡。主区把它固定在输入框上方，不跟消息滚走；
   * 已回答（`resumed=true`）或没有挂起时为 null。
   */
  const activeQuestion = useMemo<SuspendedPartData | null>(() => {
    for (let messageIndex = messageStates.length - 1; messageIndex >= 0; messageIndex -= 1) {
      const units = messageStates[messageIndex]?.units ?? []
      for (let unitIndex = units.length - 1; unitIndex >= 0; unitIndex -= 1) {
        const unit = units[unitIndex]!
        if (unit.kind !== 'question') continue
        if (unit.data.resumed !== true && unit.data.suspendPayload) return unit.data
      }
    }
    return null
  }, [messageStates])

  /** 是否有待回答的问题（布尔量：只在有 / 无之间翻转，下面的 effect 不跟着消息重跑） */
  const hasActiveQuestion = activeQuestion !== null

  /**
   * **有待回答的问题就切回主会话**。
   *
   * 问题卡固定在输入框上方，而输入框与 dock 都在「主会话」tab 里 —— 用户如果在看某个子 agent
   * 的过程，agent 在等回答、界面上却什么都看不到。这是**阻塞操作**，和"子助手开跑"那种非阻塞活动
   * 不是一回事：后者不抢视图（只在自己 tab 上转圈），前者必须把人叫回来。
   *
   * 只在"变成有待回答"那一次切；之后用户自己点回子 tab 不会被反复拽回来
   * （依赖的是布尔量，不是每次消息变化）。
   */
  useEffect(() => {
    if (!hasActiveQuestion) return
    setActiveSessionTab(MAIN_SESSION_TAB)
  }, [hasActiveQuestion])

  /** 正在跑的子助手名字（运行指示用；只在这一项变化时重渲染） */
  const activeSubAgentName = useActiveSubAgentName()

  /**
   * 库内已终态的子 run id：运行指示退回 parts（冻在起跑快照）判活前先与它相认，
   * 否则唤醒轮里会把已经跑完的子助手一直报成「正在干活」。
   * 引用只在终态成员变化时换，不跟 100ms 实时窗重渲染。
   */
  const settledSubAgentRunIds = useSettledSubAgentRunIds()

  /**
   * 一轮**结束后对账**：把侧栏列表与该会话详情失效重取。
   *
   * 为什么要这一步：这一轮在服务端改了三样前端看不到的东西 ——
   * **轮数 +1**、token 累计、以及首轮结束时的**自动命名**（标题）。
   * 标题另有 `data-conversation-title` 实时推送（见 `onData`），但轮数 / 累计 / 列表排序
   * 只在库里变，不重取就一直显示旧值（"跑完还是 0 轮"这种）。两个小请求，换一次干净的对账。
   *
   * 只在**从流式回到空闲**那一次触发（用 ref 记"刚才确实在跑"），不是每次渲染都拉。
   */
  const wasStreaming = useRef(false)
  useEffect(() => {
    if (streaming) {
      wasStreaming.current = true
      return
    }
    if (!wasStreaming.current) return
    wasStreaming.current = false
    void queryClient.invalidateQueries({ queryKey: ['ai', 'conversations'] })
    const detailId = activeConversationIdRef.current ?? (isNew ? undefined : conversationId)
    if (detailId) {
      void queryClient.invalidateQueries({ queryKey: ['ai', 'conversation', detailId] })
      // 子 agent 的 tab 条吃的是运行列表（`SessionTabs` 的 `run/list`）：这一轮里子 run 的起止
      // 都发生在轮内，轮结束对一次账，刚跑完的子助手才会出现在 tab 上（以及能切到库里的完整时间线）
      void queryClient.invalidateQueries({ queryKey: runsQueryKey(detailId) })
    }
  }, [streaming, isNew, conversationId, queryClient])

  /**
   * 从库里重建本会话的历史（刷新 / 直接用地址打开 / 从侧栏点进来都走这里）。
   *
   * 三个必须做到的点：
   * 1. **翻页取全**（单页上限 100，见 `TIMELINE_PAGE_SIZE`）；
   * 2. **失败必须显示**：早先 `Promise.all` 抛错后既不提示也不回显，页面看起来就是"点了没反应"
   *    （真实原因是 400 被吞掉），排障成本极高；
   * 3. **新会话不拉**（`new` 只是占位，还没有会话 id）。
   */
  useEffect(() => {
    if (isNew) {
      setMessages([])
      setLoading(false)
      return
    }
    // new → 真实 id：消息已经在本轮流里，历史不需要再拉；
    // 这里若照常 setLoading(true)，就是用户看到的"发出去闪一下"。
    if (adoptedConversationRef.current === conversationId) {
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    void (async () => {
      try {
        const [items, runs] = await Promise.all([
          loadWholeTimeline(client, conversationId),
          // 与主区 tab 条的 `run/list` 共用一份缓存（同键的并发请求由 Query 合并）：
          // tab 条每次挂载都要这份数据，这里再单发一次就是同一页白打两次
          queryClient.fetchQuery({
            queryKey: runsQueryKey(conversationId),
            queryFn: () => loadWholeRuns(client, conversationId),
          }),
        ])
        if (cancelled) return
        /**
         * 历史装载**不能直接覆盖**：挂载时恢复链路可能已经接回正在跑的流，
         * 补发内容是边到边渲染的 —— 一覆盖就把已经渲染出来的部分抹掉，看起来就是"刷新后没重连"。
         * 按 id 归并：**同一条消息（messageId 相同）以流里那份为准**，历史只补它没有的那些。
         */
        const history = toUIMessages(items, runs)
        setMessages((current) => {
          if (current.length === 0) return history
          const liveIds = new Set(current.map((message) => message.id))
          return [...history.filter((message) => !liveIds.has(message.id)), ...current]
        })
      } catch (loadError) {
        if (cancelled) return
        setErrorText(
          `会话历史加载失败：${loadError instanceof Error ? loadError.message : String(loadError)}`,
        )
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [client, conversationId, isNew, queryClient, setMessages])

  const agents = agentsQuery.data?.agents ?? []
  const activeAgent = agents.find(
    (agent) => agent.key === (agentKey ?? agentsQuery.data?.defaultAgentKey),
  )
  /**
   * 右下角统计：**整个会话的累计**（用户口径，2026-11-14 明确：步与 token 都是所有轮次之和）。
   *
   * 口径依据：`toUIMessages` 是**一个根 run = 一条 user + 一条 assistant**，历史每一轮的
   * `data-run-usage` 都挂回对应的助手消息，实时这一轮挂 `data-step-usage` —— 消息列表本身就是账本，
   * 相加即可，不用额外接口。轮数 = 助手消息条数（含正在流的这条；"+1"会多算一轮，踩过）。
   * 若将来一轮产出多条 assistant 消息，要改成按 `data-run` 的 runId 去重计数。
   */
  const sessionUsage = sessionUsageOf(viewMessages)
  const usage = sessionUsage?.usage ?? null
  const turn = sessionUsage?.turns ?? 1
  /** 本轮用量：只进点击气泡（累计算的胶囊看不出"这一轮花了多少"） */
  const currentUsage = currentTurnUsage(viewMessages)

  /**
   * 用户主动停止。
   *
   * **必须三条都做**：
   * 1. `stop()` 只断本地连接，生成还在服务端跑 —— 真正取消是 `/agent/run/stop`
   *    （跨副本时服务端自己广播，前端不关心）；
   * 2. 恢复流也要停掉：它是同一轮的另一个消费者，不 abort 会继续把事件画回界面；
   * 3. 停止请求在途期间挡住恢复链路（`stopping` / `stoppingRef`），否则服务端还没停完，
   *    恢复链路又把流接回来，界面重新点亮「正在思考」（issue 7）。
   *
   * `runId` 可能已经丢了（刷新 / 换设备）：带上 `conversationId` 让服务端按会话兜底找。
   */
  const stopRun = async () => {
    const target = runIdRef.current
    const conversation = activeConversationIdRef.current
    if (!target && !conversation) return
    stoppingRef.current = true
    setStopping(true)
    void stop()
    stopRecovery()
    try {
      await client.agent.stopRun({
        ...(target ? { runId: target } : {}),
        ...(conversation ? { conversationId: conversation } : {}),
      })
      // 停止成功后清掉本地 runId：下一轮起跑前不应该再拿它去停止 / 续流
      if (!target || runIdRef.current === target) runIdRef.current = undefined
      setRunId(undefined)
    } catch (stopError) {
      setErrorText(stopError instanceof Error ? stopError.message : String(stopError))
    } finally {
      // 停止请求返回 ≠ run 已落成 canceled（runner 还要走收尾）；这段时间继续挡住恢复链路，
      // 否则快照会读到 running、把流接回来，界面重新点亮「正在思考」
      if (stopTimerRef.current) clearTimeout(stopTimerRef.current)
      stopTimerRef.current = setTimeout(() => {
        stopTimerRef.current = null
        stoppingRef.current = false
        setStopping(false)
      }, STOP_RECOVERY_COOLDOWN_MS)
    }
  }

  /**
   * 回答工具挂起的问题：POST `/agent/chat/resume`，拿到同一轮的续跑流，
   * 用 `readUIMessageStream` 把它并回**原助手消息**（不是新开一条）。
   *
   * 为什么不用 `useChat` 的 `sendMessage`：那会生成一条新的用户消息 / 新的一轮；
   * 挂起的语义是"同一轮从工具处继续"，用户答案不是新的聊天输入。
   *
   * 三条时序要求（都踩过）：
   * 1. **提交动作只覆盖"请求被接受"这一段**：早先整个函数 `await` 到续跑流结束才返回，
   *    于是服务端已经在疯狂输出、卡片却一直显示「提交中…」，用户以为没提交成功；
   * 2. **续跑期间要算"在跑"**（`resuming`）：否则 `useChat` 的 `status` 停在 `ready`，
   *    「AI 正在处理」的指示与停止入口都会消失；
   * 3. **发请求之前就要把"本地在消费"标记打开**（ref 同步生效）：`resuming` 是 state，
   *    要等渲染；而服务端一收到 resume 就 `markRunning` —— 这段窗口里恢复链路会另开一条流，
   *    抢走 Redis 单槽的 clientId（见 `resumeInFlightRef`）。
   *
   * 所以：**先占位**（在途 ref + `resuming`）→ 发请求 → 成功立刻把这题标成"已回答"
   * （dock 收起、时间线留只读记录）→ 把续跑流交给后台消费，函数马上返回。
   * 失败 / 中断则回落空闲，并交给恢复链路按需接回（服务端可能其实已经收到答案在跑）。
   */
  const answerQuestions = async (input: AnswerQuestionsInput) => {
    const seed =
      viewMessages.find((message) =>
        message.parts.some(
          (part) =>
            part.type === 'data-tool-call-suspended' &&
            (part as { data?: { toolCallId?: string } }).data?.toolCallId === input.toolCallId,
        ),
      ) ?? viewMessages[viewMessages.length - 1]
    if (!seed) return
    /** 提交前那份挂起数据：续跑流里的同 id 块会覆盖它，问题原文得从这里补回来 */
    const seedSuspended = seed.parts.find((part) => {
      if (part.type !== 'data-tool-call-suspended') return false
      const data = (part as { data?: SuspendedPartData }).data
      return data?.toolCallId === input.toolCallId
    }) as { data?: SuspendedPartData } | undefined
    /**
     * 续跑块只带 `resumed: true`（AI SDK 同 id 后者覆盖前者），问题原文会被冲掉；
     * `markSuspendedAnswered` 负责补回 `suspendPayload` 并挂上本轮答案
     * —— 回答完的问题卡要在原位置留成记录（同一个函数也用于第一个续跑块到达之前）。
     */
    const withAnsweredRecord = (message: UIMessage): UIMessage =>
      markSuspendedAnswered(message, {
        ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
        answers: input.answers ?? [],
        ...(input.cancelled ? { cancelled: true } : {}),
        ...(seedSuspended?.data?.suspendPayload
          ? { suspendPayload: seedSuspended.data.suspendPayload }
          : {}),
      })

    /**
     * **发请求之前同步占位**：`begin` 里既写 ref（恢复入口据此让路，立刻生效），
     * 又打开 `resuming`（渲染用）。请求段的所有失败形态（网络 / 非 2xx / 没有流）
     * 都在 `send` 里抛出，由 `submitResumeRequest` 统一回落空闲 + 按需接回恢复。
     */
    const response = await submitResumeRequest(
      {
        begin: () => {
          resumeInFlightRef.current = true
          setResuming(true)
        },
        clear: () => {
          resumeInFlightRef.current = false
          setResuming(false)
        },
        recover: startRecovery,
      },
      async () => {
        const next = await fetch(`${client.agent.chatResumeUrl()}?protocol=agui`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(await client.agent.authHeaders()),
          },
          body: JSON.stringify(input),
        })
        if (!next.ok) {
          const detail = await next.text().catch(() => '')
          throw new Error(detail || `续跑失败（HTTP ${next.status}）`)
        }
        if (!next.body) throw new Error('续跑没有返回流')
        return next
      },
    )

    /**
     * **先把这题标成已回答**：不等第一个续跑块到达。
     *
     * 为什么要抢先：服务端从收到答案到吐出第一块之间有一段（模型重新起算）——
     * 这段时间里 dock 上的问题卡还挂着、按钮还是「提交中…」，用户看到的就是"没提交成功"。
     * 标成 answered 之后：dock 立刻收起，这组问答以只读形态留在时间线里。
     */
    setMessages((current) =>
      current.map((message) => (message.id === seed.id ? withAnsweredRecord(message) : message)),
    )

    /** 后台消费续跑流：不 await（上面的理由），失败只影响提示，不回滚已回答的记录 */
    void (async () => {
      try {
        const parsed = parseJsonEventStream({
          stream: response.body as ReadableStream<Uint8Array>,
          schema: uiMessageChunkSchema,
        }) as unknown as ReadableStream<
          { success: true; value: UIMessageChunk } | { success: false; error: unknown }
        >
        // `parseJsonEventStream` 交的是 `ParseResult`：成功解一层，失败直接终止流。
        const chunks = parsed.pipeThrough(
          new TransformStream<
            { success: true; value: UIMessageChunk } | { success: false; error: unknown },
            UIMessageChunk
          >({
            transform(result, controller) {
              if (result.success) controller.enqueue(result.value)
              else controller.error(result.error)
            },
          }),
        )
        // 续跑流若带新的 message id，SDK 会重置 parts（把这一轮前面的内容清掉）——
        // 先把 start 的 id 钉回原消息，续跑内容才会**追加**而不是覆盖
        const pinned = pinResumeMessageId(chunks, seed.id)
        for await (const updated of readUIMessageStream({ message: seed, stream: pinned })) {
          // 续跑是同一轮的延长：id 必须保持不变，否则界面上会多出一条助手消息
          setMessages((current) =>
            current.map((message) =>
              message.id === seed.id ? withAnsweredRecord({ ...updated, id: seed.id }) : message,
            ),
          )
        }
      } catch (cause) {
        setErrorText(`续跑中断：${cause instanceof Error ? cause.message : String(cause)}`)
        // 流断了但服务端可能还在跑：先回落空闲（清掉在途标记，恢复链路才能进场），
        // 再交给它按需接回（`startRecovery` 内部先取快照，没有进行中的轮就什么都不做）
        resumeInFlightRef.current = false
        setResuming(false)
        startRecovery()
      } finally {
        // 收尾即回到空闲：`streaming` 随之回落，"轮结束后对账"那个 effect 会刷新列表与详情
        resumeInFlightRef.current = false
        setResuming(false)
      }
    })()
  }

  /**
   * **空会话态**：没有任何消息（且已加载完）时，整页换成居中的品牌 + 输入框。
   *
   * 判据是"空"，不是"路由是不是 new"：工作区里的「+」会**先把会话建好**再跳过去（真实 id），
   * 这时它同样是空会话，用户看到的应该和 `/new` 一样（居中输入、无页头、无右栏）。
   * 2026-11-22 之前只看 `isNew`，于是从工作区新建的会话掉回了普通布局（用户反馈）。
   *
   * 三个排除项：`loading`（历史还在路上，别先闪一下空态）、`error` / `errorText`
   * （加载失败要显示报错，不能被空态吞掉）、`streaming`（排队续跑 / 服务端起跑时消息
   * 可能还没进本地 store，那时也不该退回空态）。
   */
  const isLanding = !loading && !error && !errorText && viewMessages.length === 0 && !streaming

  /**
   * 这一轮用哪个 agent。多 agent 时是下拉；页头与新会话居中态**共用同一份**，避免两处各造一套
   * （值、禁用态、改选口径要一致）。只有一个 agent 时不出下拉，由调用方显示名字。
   */
  const agentSelect =
    agents.length > 1 ? (
      <DictSelect
        size="sm"
        triggerClassName="h-8 w-40"
        options={agents.map((agent) => ({ label: agent.name, value: agent.key }))}
        value={agentKey ?? agentsQuery.data?.defaultAgentKey ?? null}
        // 改选只对"接下来这一轮"生效（服务端每轮从入参取 agentKey）
        onValueChange={(next) => setAgentKeyOverride(next)}
        disabled={streaming}
      />
    ) : null

  /**
   * 输入框（含排队消息）：**新会话居中态与常规对话底部共用同一份**。
   *
   * 为什么不各写一遍：附件预检 / 长文本转附件 / 模型与文件权限 / 提交逻辑都在里面，
   * 复制一份必然漂移（改了一处忘了另一处，新会话能发的表和会话里能发的不一样）。
   */
  /**
   * 统计行文案（卡片下方那一行）：`12 轮 · 12 步 · 均速 253 tok/s · 累计耗时 95.3s`。
   *
   * 直接复用 `format.ts` 的纯函数拼装：轮 / 步口径与气泡里那句一致，均速只在有耗时的时候出现。
   */
  const turnMetaText = (() => {
    const steps = typeof usage?.stepCount === 'number' ? usage.stepCount : 0
    return [
      `${turn} 轮 · ${steps} 步`,
      usageSpeedText(usage),
      typeof usage?.durationMs === 'number' ? `累计耗时 ${durationText(usage.durationMs)}` : null,
    ]
      .filter((part): part is string => Boolean(part))
      .join(' · ')
  })()

  /**
   * **上下文占用**：本轮输入 token ÷ 当前模型窗口（DSH 统计行那个百分比）。
   *
   * 三条口径：
   * - 分子用**本轮**的 `inputTokens`（含缓存命中），这是真正塞进窗口的量；
   * - 分母用当前模型的 `contextWindow`，模型没声明窗口就不显示（不拿猜测值凑）；
   * - 超过 100% 时按 100% 显示，并在 title 里如实写"已超窗口"——截断是真实会发生的事，
   *   藏起来只会让人以为还有余量。
   */
  const contextUsage = (() => {
    const window = availableModels.current?.contextWindow ?? null
    const used = typeof currentUsage?.inputTokens === 'number' ? currentUsage.inputTokens : null
    if (!window || used === null || window <= 0) return null
    const percent = Math.min(Math.round((used / window) * 100), 100)
    return { percent, used, window, over: used > window }
  })()

  const composer = (
    <PromptInputProvider
      key={editingQueue ? `queue-${editingQueue.id}` : 'composer'}
      initialInput={editingQueue?.message ?? ''}
    >
      <QueuedRuns
        items={queueQuery.data ?? []}
        editingId={editingQueue?.id ?? null}
        onEdit={setEditingQueue}
        onRemove={removeQueueItem}
      />
      {/* 已选技能：输入框**外面**的左上角（放进 InputGroup 会被 items-center 居中） */}
      <SkillTags />
      <PromptInput
        /**
         * 附件的大小 / 类型校验**刻意不交给 `PromptInput` 的 `maxFileSize` / `accept`**，
         * 而是放在下面的提交预检（`scanFiles`）里做。两条原因：
         *
         * 1. `accept` 只是文件选择框的提示，**粘贴进来的文件根本不过它**，拦不住；
         * 2. `maxFileSize` 是"整批里有一个超限就把**这一批全丢掉**"的粗粒度行为 ——
         *    用户粘三张图、其中一张大了点，结果三张全没了，且提示只有一句"都超限"。
         *
         * 提交预检给的是逐文件的原因（哪个、为什么、多大），且**有不合格的就不发这一轮** ——
         * 静默丢掉用户粘进来的东西，比让他重来一次更糟。
         */
        accept={ATTACHMENT_ACCEPT}
        multiple
        onSubmit={async ({ text, files }) => {
          const raw = text.trim()
          if ((!raw && files.length === 0) || streaming || attachmentUpload.uploading) {
            return
          }
          if (editingQueue) {
            if (!raw) return
            try {
              await client.agent.queue.update({
                conversationId,
                queueId: editingQueue.id,
                message: raw,
              })
              setEditingQueue(null)
              toastSuccess('已更新排队消息')
              await queueQuery.refetch()
            } catch (error) {
              toastError(error instanceof Error ? error.message : '更新排队消息失败')
            }
            return
          }

          /**
           * 超长文本转附件：`message` 有 8000 字符上限（`AgentChatSchema`），
           * 用户粘日志 / 长文时不该只看到一个 400。全文落成 .md 附件，
           * 正文换成一句说明；上传 / 校验 / 气泡展示都复用现有附件链路。
           */
          const { content, file: longTextFile } = splitLongText(raw)
          let messageFiles = files
          // 待发附件：只认本地文件（`files` 是 PromptInput 从附件状态里整理出来的）
          const localFiles = files
            .map((part) => part.rawFile)
            .filter((file): file is File => file instanceof File)

          if (longTextFile) {
            if (localFiles.length + 1 > CHAT_ATTACHMENT_MAX_COUNT) {
              toastError(
                `长文本会转成一个附件，但一轮最多带 ${CHAT_ATTACHMENT_MAX_COUNT} 个，请先移除一个`,
              )
              return
            }
            if (longTextFile.size > CHAT_ATTACHMENT_MAX_BYTES) {
              toastError(`内容超过 ${formatFileSize(CHAT_ATTACHMENT_MAX_BYTES)}，请分段发送`)
              return
            }
            // 气泡里也要看得到这份附件：与 PromptInput 的附件 part 同形（url 用本地对象地址）
            messageFiles = [
              ...files,
              {
                type: 'file',
                mediaType: longTextFile.type,
                filename: longTextFile.name,
                url: URL.createObjectURL(longTextFile),
                rawFile: longTextFile,
              },
            ]
            localFiles.push(longTextFile)
            // 超过内联上限的部分服务端会截断（模型读不到），先说清楚，别让用户以为整份都喂进去了
            const truncated = raw.length > CHAT_ATTACHMENT_TEXT_INLINE_LIMIT
            toastSuccess(
              `内容较长，已转为附件「${longTextFile.name}」` +
                (truncated
                  ? `（超过 ${CHAT_ATTACHMENT_TEXT_INLINE_LIMIT.toLocaleString()} 字的部分模型读不到）`
                  : ''),
            )
          }

          const scanned = scanFiles(localFiles, inputModalities)
          if (scanned.rejected.length > 0) {
            // 有不合格的**整轮不发**：静默丢掉用户粘进来的东西，比让他重来一次更糟
            toastError(rejectedText(scanned.rejected))
            throw new Error('附件不符合要求，已取消本次发送')
          }
          /**
           * 数量也整轮不发（与 `AgentChatSchema.attachments` 的 `.max()` 同一个常量）。
           *
           * 为什么不"自动只带前 N 个"：那等于**背着用户丢掉**他明确选中的文件，
           * 而他以为都发出去了。宁可挡住这一轮、让他自己决定去掉哪几个。
           */
          if (scanned.accepted.length > CHAT_ATTACHMENT_MAX_COUNT) {
            toastError(
              `一轮最多带 ${CHAT_ATTACHMENT_MAX_COUNT} 个附件，当前有 ${scanned.accepted.length} 个，请先移除多余的`,
            )
            throw new Error('附件数量超出上限，已取消本次发送')
          }

          setErrorText(undefined)
          clearError()

          let attachments: ChatAttachmentModel[] = []
          if (scanned.accepted.length > 0) {
            try {
              attachments = await attachmentUpload.upload(scanned.accepted)
            } catch (uploadError) {
              const reason =
                uploadError instanceof Error ? uploadError.message : String(uploadError)
              toastError(`附件上传失败：${reason}`)
              // 抛出去让 `PromptInput` 知道"这一轮没发成"，输入框里的附件与文字都留着
              throw uploadError
            }
          }

          /**
           * **不 await**：AI SDK 的 `sendMessage` 要等整轮流结束才 resolve，而 `PromptInput`
           * 是「onSubmit resolve 后才清空输入框」—— await 它会让用户在整个回复期间
           * 看到旧内容还留在输入框里（表现为「发完消息没清空」）。
           *
           * 这里只等「提交完成」：失败仍会通过 useChat 的 error 状态 + 下面的 catch 提示；
           * 附件上传失败那种**提交前**的错误依旧 throw（PromptInput 会保留输入让用户重试）。
           */
          void sendMessage(
            {
              text: content,
              // 直接把附件 part 交给 useChat：消息里因此带上 file part，气泡里就能显示附件。
              // 真正发给服务端的不是它，而是 metadata 里那份"存储 key + 元数据"
              // （part 里装的是预览地址，服务端要的是 key，见 prepareSendMessagesRequest）
              ...(messageFiles.length > 0 ? { files: messageFiles } : {}),
            },
            /**
             * `sentAt` 是**发送时刻**（本地时间）：用户消息底部要显示 `10:52`。
             * 历史里由时间线的 `startedAt` 重建；实时这条只能自己记 —— 服务端要等这轮落库才有时间。
             */
            { metadata: { attachments, sentAt: new Date().toISOString() } },
          ).catch((sendError: unknown) => {
            toastError(sendError instanceof Error ? sendError.message : '发送失败，请重试')
          })
        }}
      >
        {/* 待发附件条：粘完、发之前就能看清带了什么（图给缩略图，别的给文件名与大小） */}
        <PromptInputBody>
          <PromptInputAttachmentsBar onPreviewImage={previewAttachments} />
          {/*
            占位文案按断点分两份：桌面那份带「⌘/Ctrl + Enter 发送，Enter 换行」，
            手机上没有这两个键，提示是错的；而且 90 字塞进 390px 的输入框只会被裁成一截
            （textarea 是 `field-sizing-content`，placeholder 不参与高度计算）。
            用 `isMobile` 而不是 CSS：文案要换整句，不是隐藏某一段；桌面分支一字未改。
          */}
          {/*
            `/` 触发技能选择 + 已选标签：外壳仍是普通 textarea（附件 / 粘贴 / 快捷键
            都走原链路），只多了菜单与标签，见 `skill-slash-input.tsx`。
          */}
          <SkillSlashInput
            placeholder={
              isMobile
                ? '说说你想做什么…（可粘贴图片 / 文件）'
                : `说说你想做什么…（⌘/Ctrl + Enter 发送，Enter 换行；可粘贴图片 / 文件，长文本自动转附件，${ATTACHMENT_LIMIT_TEXT}）`
            }
            submitOn="mod+enter"
            /**
             * 粘贴超过阈值的纯文本 → 直接变成附件，输入框留空给用户写自己的问题。
             * 这是主路径；`onSubmit` 里的 `splitLongText` 只是"手打超过 8000 字"的兜底。
             */
            pasteTextAsAttachment={{
              minChars: LONG_TEXT_PASTE_MIN_CHARS,
              toFile: createLongTextFile,
              onConverted: (file) =>
                toastSuccess(`长文本已转为附件「${file.name}」，输入你的问题即可发送`),
            }}
          />
        </PromptInputBody>
        {/*
          输入区底排（参考 DSH，2026-12-04）：
          左 = 「附件」与「文件权限」这类"这一轮怎么发"的开关；右 = 「用哪个模型」与发送 ——
          模型是"发出去用谁"，和发送键放一起读起来是一件事。
          轮次 / 用量这类**统计**不进卡片：它们在卡片下方单独一行（见 composer 末尾）。
        */}
        <PromptInputFooter className="flex-wrap gap-2 sm:flex-nowrap">
          <PromptInputTools>
            <PromptInputAttachmentButton
              disabled={streaming || !attachmentsAllowed}
              tooltip={
                streaming
                  ? '正在回复中，回复结束后再上传'
                  : attachmentsAllowed
                    ? '上传图片或文件（也可直接粘贴）'
                    : '当前模型不支持图片 / 文件输入：可在后台「模型管理」声明，或换一个模型'
              }
            />
            <span
              className="shrink-0"
              title="沙箱内的文件权限：可写 = 能改本会话工作区；只读 = 不能改（临时目录除外）。能不能出沙箱由部署决定，用户选不到"
            >
              <SegmentedControl
                size="sm"
                value={fileAccess}
                options={[
                  { value: 'workspace-write', label: '可写' },
                  { value: 'read-only', label: '只读' },
                ]}
                onValueChange={chooseFileAccess}
                disabled={streaming}
              />
            </span>
            {!attachmentsAllowed ? (
              // 这一条**手机上也要显示**：挡住的不是一个可选提示，而是"为什么上传键点不动"。
              // 上传键此时是 disabled，唯一解释在 tooltip 里，而触摸设备看不到 tooltip。
              // 工具区本来就会换行（见 `PromptInputTools`），多这 9 个字不会把别的按钮挤掉。
              <span className="text-xs text-muted-foreground">当前模型不支持附件</span>
            ) : inputModalities === null ? (
              // 未声明 ≠ 不支持：国内厂商的"列模型"接口普遍不给模态，所以只提醒、不拦。
              // 真不能收图时，服务端会明确报错（3312），比在这里瞎猜强。
              <span
                className="hidden text-xs text-muted-foreground sm:inline"
                title="后台「模型管理」里可以声明该模型支持哪些输入模态"
              >
                该模型未声明输入模态，图片 / 文件可能读不了
              </span>
            ) : null}
            {attachmentUpload.uploading ? (
              <span className="text-xs text-muted-foreground">
                正在上传附件 {attachmentUpload.progress.done}/{attachmentUpload.progress.total}…
              </span>
            ) : null}
          </PromptInputTools>
          {/*
            右侧只放「模型 + 发送」：一个是"这一轮发给谁"，一个是"发出去"。
            用量已经移到卡片下方的统计行，这一组不会再被挤成省略号，窄屏也放得下。
          */}
          <div className="ml-auto flex min-w-0 items-center justify-end gap-2">
            {/* 模型选择与发送放一起：都是"这一轮发给谁" */}
            <ModelPicker value={modelId} onChange={chooseModel} disabled={streaming} />
            {/* 流式中这个按钮就是"停止"（内部按 status 换成方块图标），onStop 里做真正的取消 */}
            {/*
              发送 / 停止是输入区的主操作：手机上 icon-sm 只有 28px，拇指容易点偏，
              base 抬到 32px；lg 起 size-7 覆盖回原尺寸（桌面输入区右下角与改动前一致）
            */}
            <PromptInputSubmit
              status={busy ? 'streaming' : status}
              onStop={() => void stopRun()}
              className="size-8 lg:size-7"
            />
          </div>
        </PromptInputFooter>
      </PromptInput>
      {/*
        卡片**下方**的统计行（参考 DSH，2026-12-04）：轮次 / 步数 / 均速 / 用量。
        放卡外的理由：这些数是"刚发生了什么"，不是"这次怎么发" ——
        塞进卡片底部会把主操作（发送）挤到角落，也让卡片每轮都换高度。
      */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 pt-1.5 text-[11px] text-muted-foreground">
        <span
          className="flex min-w-0 items-center gap-1"
          title="轮 / 步是排查「这轮为什么贵」的上下文"
        >
          <GaugeIcon className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">{turnMetaText}</span>
        </span>
        {contextUsage ? (
          <span
            className="flex min-w-0 items-center gap-1"
            title={`本轮输入 ${contextUsage.used.toLocaleString()} / 窗口 ${contextUsage.window.toLocaleString()}${contextUsage.over ? '（已超窗口，会被裁剪）' : ''}`}
          >
            <span
              aria-hidden
              className={
                contextUsage.percent >= 90
                  ? 'grid size-3.5 place-items-center rounded-full border-2 border-destructive'
                  : 'grid size-3.5 place-items-center rounded-full border-2 border-border'
              }
            />
            上下文 {contextUsage.percent}%
          </span>
        ) : null}
        <UsageLine usage={usage} current={currentUsage} />
        {runId ? (
          <span className="hidden font-mono text-[11px] text-muted-foreground/70 xl:inline">
            run {runId}
          </span>
        ) : null}
      </div>
    </PromptInputProvider>
  )

  return (
    <>
      {/*
        常规会话（非新会话）：对话区 + 右栏，可拖动分栏（右栏可关，开关在页头）。
        右栏**顶到最上面**：页头（标题 / agent / 复制 id / 右栏开关）归属**左栏**，
        分栏组独占整个 section —— 右栏因此不再被页头压下一行，两栏顶部齐平；
        "页头右边那一排控件"也因此落在 timeline 页头右侧（它跟着页头进了左栏）。
      */}
      {/*
        分栏组的高度**必须由 flex 决定**，不能吃库的内联 `height: 100%`：
        本页是「分栏组独占 section」的竖排 flex，`100%` 按的是整个 section 的高度。
        这层溢出被父级 `overflow-hidden` 裁掉后，最外层仍留下可被程序滚动的余量 ——
        切右栏 tab 时焦点一动，整页就被顶上去一截。传 `height: auto` 覆盖掉内联值，
        交给 `flex-1` 分配"剩余空间"。
      */}
      {isLanding ? (
        /*
          新会话：没有页头、没有 tab 条，也不显示右栏 —— 只有居中一块品牌与输入框。
          移动端唯一要留的是「会话列表」入口（它平时的位置在页头里）。
        */
        <div className="flex h-full min-h-0 flex-col">
          {/* 与常规会话同一张通栏纸：新会话与老会话之间只差内容，不差底座 */}
          <div className="chat-paper relative flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-10">
            {!isMobile && shell?.sidebarCollapsed ? (
              // 空会话没有页头：收起会话栏之后这一屏就没有任何导航了，悬浮一组同样的图标
              <div className="absolute top-2 left-2 z-10 flex items-center gap-1 rounded-lg bg-surface-2/80 p-1 backdrop-blur-sm">
                <CollapsedNav onExpand={shell.expandSidebar} />
              </div>
            ) : null}
            {isMobile && shell ? (
              /*
              同上：空态里这个入口是**唯一**的会话列表入口，不能只有一个 12px 字形。
              `top-2 left-2` 让 32px 的方块与页面 24px 的内边距对齐（视觉重心仍在左上角）。
              空态只在手机上带这个按钮，桌面无变化。
            */
              <IconText
                icon={<MessagesSquareIcon />}
                size="small"
                type="primary"
                tooltip="会话列表"
                aria-label="会话列表"
                className="absolute top-2 left-2 size-8 justify-center rounded-md bg-surface-2 hover:bg-surface-3"
                onClick={shell.openConversations}
              />
            ) : null}
            {/* `m-auto` 而不是 `justify-center`：内容比视口高时（窄屏 + 展开的附件条）
              居中会把顶部裁掉，auto 边距在没空间时会自己收成 0 */}
            <div className="m-auto flex w-full max-w-3xl flex-col items-center gap-6">
              <div className="flex flex-col items-center gap-2.5 text-center">
                <span className="grid size-12 place-items-center rounded-2xl bg-brand text-white shadow-sm">
                  <TerminalSquareIcon className="size-6" strokeWidth={2.2} />
                </span>
                <h1 className="font-heading text-2xl font-semibold tracking-tight">{AppName}</h1>
                <p className="text-sm text-muted-foreground">
                  说说你想做什么 —— 它会自己规划、调用工具，必要时派子 agent 分头干
                </p>
              </div>
              <div className="flex w-full flex-col gap-2">
                {/* 输入框上方一行：这一轮用哪个助手（多 agent 时可直接换） */}
                <div className="flex min-w-0 items-center gap-1.5 px-1 text-xs text-muted-foreground">
                  <BotIcon className="size-3.5 shrink-0" />
                  {agentSelect ?? (
                    <span className="truncate">{activeAgent?.name ?? '未配置助手'}</span>
                  )}
                </div>
                {composer}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <ResizablePanelGroup
          orientation="horizontal"
          className="min-h-0 flex-1"
          style={{ height: 'auto' }}
        >
          {/*
          `contain: paint` 是**必需**的，不是保险（实测）：栏里能塞很长的内容（子助手过程曾经到过
          8000px，系统指令快照与文件树也不短），即使被面板内部滚动区裁住，它的可滚动溢出仍会被算进
          `document.scrollingElement.scrollHeight`（900 → 8149）——于是整页多出一条滚动条、切换 tab 时
          整屏被顶动。只加 `overflow: hidden` / `clip` 都压不住，`contain: paint` 才能把它从根滚动区隔离。
        */}
          <ResizablePanel
            defaultSize="45%"
            minSize={320}
            className="h-full"
            style={{ overflow: 'hidden', contain: 'paint' }}
          >
            {/* 对话区是「45 : 55」里的 45（相对内层分栏），最小 320px 保住输入区与消息列 */}
            {/*
            对话区是**一整张通栏的纸**（2026-12-03 晚改）：
            原先（2026-11-21）是"灰底画布 + 内缩的圆角白纸"，用 `p-2 sm:p-3` 留出一圈缝隙。
            那圈缝隙在窄栏里是"立体感"，在通栏工作台里就是**白丢的三面空间** —— 用户指着
            上 / 左 / 右三条缝要求去掉（对比 DSH：三栏是齐平的，靠发丝线分界）。
            现在：纸面直接顶到面板边缘，与左右两栏之间各一条 `border`（分栏手柄本身就是那根线），
            层与层的区别交给纸色与导轨色的明度差，不再靠留白硬撑。
          */}
            <div className="flex h-full min-h-0 flex-col">
              <div className="chat-paper flex min-h-0 flex-1 flex-col overflow-hidden">
                <header className="flex min-w-0 items-center gap-2 px-4 pt-3 pb-2 sm:px-6">
                  {/* 移动端：「会话列表」抽屉入口（桌面由左侧会话栏承担） */}
                  {isMobile && shell ? (
                    /*
                    `IconText` 只有字形那么大（12px）—— 390px 上等于一个点不中的小点。
                    给它一个 32px 的方形热区（`size-8` + 居中 + 按键底色），手指才落得准。
                    这一段只在 `isMobile` 分支里渲染，桌面页头根本没有它。
                  */
                    <IconText
                      icon={<MessagesSquareIcon />}
                      size="small"
                      type="primary"
                      tooltip="会话列表"
                      aria-label="会话列表"
                      className="size-8 shrink-0 justify-center rounded-md bg-surface-2 hover:bg-surface-3"
                      onClick={shell.openConversations}
                    />
                  ) : null}
                  {/*
                    会话栏收起后，导航入口挪到标题左边（用户口径：icon 都放在会话标题的左边）。
                    顺序：展开会话栏 / 返回管理台 / 新建会话 —— 就是展开态左栏顶部那几个动作，
                    收起后它们没有栏可待，只能在页头排一行。只在桌面 + 收起态出现。
                  */}
                  {!isMobile && shell?.sidebarCollapsed ? (
                    <>
                      <CollapsedNav onExpand={shell.expandSidebar} />
                      <span aria-hidden className="h-4 w-px shrink-0 bg-border" />
                    </>
                  ) : null}
                  <h1 className="min-w-0 flex-1 truncate font-heading text-base font-semibold sm:text-lg">
                    {isNew ? '新会话' : conversationQuery.data?.title || '会话'}
                  </h1>
                  {/*
                    页头只回答"这一屏是什么"，外加一个右栏开关。
                    助手名（只有一个助手时它是常量）与 run id 都是辅助信息 ——
                    按设计语言 §2.1「辅助内容收成一行小字放底部或角落」，run id 已经挪到
                    输入框下沿的用量行（见 composer 的 footer），这里不再占第一行。
                    多助手时那个下拉仍是功能入口，保留；单助手只留一个安静的名字。
                  */}
                  {activeAgent ? (
                    agents.length > 1 ? (
                      <div className="hidden shrink-0 lg:block">{agentSelect}</div>
                    ) : (
                      <span className="hidden shrink-0 text-xs text-muted-foreground lg:inline">
                        {activeAgent.name}
                      </span>
                    )
                  ) : (
                    <Badge variant="outline" className="hidden shrink-0 lg:inline-flex">
                      未配置
                    </Badge>
                  )}
                  {status !== 'ready' ? (
                    <Badge
                      variant={status === 'error' ? 'destructive' : 'outline'}
                      className="hidden shrink-0 lg:inline-flex"
                    >
                      {status}
                    </Badge>
                  ) : null}
                  {/* 右侧：复制会话 id + 右栏开关（换 agent 的下拉已并到标题旁，页头这一排只留两个动作） */}
                  <div className="ml-auto flex items-center gap-2">
                    {/* 会话栏收起后左栏整个没了，账号菜单只有这一个落点（展开时它在左栏底部） */}
                    {!isMobile && shell?.sidebarCollapsed ? <AccountMenu compact /> : null}
                    {/* 系统指令：一眼看这次运行用的是哪份提示词（弹窗，不展开右栏） */}
                    <IconText
                      icon={<ScrollTextIcon />}
                      size="small"
                      type="primary"
                      className="hidden lg:inline-flex"
                      tooltip="查看系统指令"
                      aria-label="查看系统指令"
                      onClick={() => setSystemPromptOpen(true)}
                    />
                    {/* 新会话还没有 id（首轮发出后地址会换成真实 id，那时这个按钮才出现） */}
                    {!isNew ? (
                      <IconText
                        icon={<CopyIcon />}
                        size="small"
                        type="primary"
                        className="hidden lg:inline-flex"
                        tooltip="复制会话 id"
                        aria-label="复制会话 id"
                        onClick={copyConversationId}
                      />
                    ) : null}
                    <Button
                      variant={(isMobile ? mobilePanelOpen : panelOpen) ? 'secondary' : 'outline'}
                      size="icon-sm"
                      // 手机上它是页头唯一的右栏入口：icon-sm 只有 28px，拇指不好点，base 抬到
                      // 32px；lg 起 size-7 还原（桌面页头按钮尺寸与位置不变）
                      className="size-8 lg:size-7"
                      aria-pressed={isMobile ? mobilePanelOpen : panelOpen}
                      aria-label={
                        (isMobile ? mobilePanelOpen : panelOpen) ? '隐藏右栏' : '显示右栏'
                      }
                      title={
                        (isMobile ? mobilePanelOpen : panelOpen)
                          ? '隐藏右栏（技能 / 任务 / 文件）'
                          : '显示右栏（技能 / 任务 / 文件）'
                      }
                      onClick={togglePanel}
                    >
                      <PanelRightIcon className="size-3.5" />
                    </Button>
                  </div>
                </header>

                <Dialog open={systemPromptOpen} onOpenChange={setSystemPromptOpen}>
                  {/*
                    `sm:max-w-*` 必须写带 sm: 的：DialogContent 自带 `sm:max-w-sm`（384px），
                    只写 `max-w-*` 会被那条媒体查询压回去 —— 第一版弹窗因此只有 384 宽。
                    `bodyScroll={false}`：组件默认会再包一层 `overflow-y-auto`，而这里的内容
                    要自己当滚动容器；两层滚动叠在一起时，内层的 `overflow-hidden` 会把溢出裁掉，
                    外层就"看不到需要滚动"，于是整个弹窗滚不动（2026-12-03 反馈）。
                    头部固定，正文单独滚动。
                  */}
                  <DialogContent
                    bodyScroll={false}
                    className="flex max-h-[85vh] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl"
                  >
                    <DialogHeader className="shrink-0 bg-surface-2 px-5 py-4">
                      <DialogTitle>系统指令</DialogTitle>
                    </DialogHeader>
                    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">
                      <div className="chat-paper rounded-lg p-3">
                        {/*
                          作用域跟着主区走：切到子助手 tab 时，这里给的是**子助手用的那份**
                          （子会话快照 / 主 agent 原稿），与右栏原先的行为一致。
                        */}
                        <ScopedSystemPrompt
                          client={client}
                          conversationId={isNew ? undefined : conversationId}
                          agentKey={agentKey ?? agentsQuery.data?.defaultAgentKey}
                          activeRunId={
                            activeSessionTab === MAIN_SESSION_TAB ? null : activeSessionTab
                          }
                        />
                      </div>
                    </div>
                  </DialogContent>
                </Dialog>

                {errorText || error ? (
                  <Alert variant="destructive" className="mx-3 sm:mx-4">
                    <AlertDescription>{errorText ?? error?.message}</AlertDescription>
                  </Alert>
                ) : null}
                {queueNotice ? (
                  <Alert className="mx-3 sm:mx-4">
                    <AlertDescription>{queueNotice}</AlertDescription>
                  </Alert>
                ) : null}

                {/*
              主区顶部是 tab 条：第一个「主会话」，其余每个子 agent 一个（`session-tabs.tsx`）。
              主会话内容作为 children 常驻挂载 —— 切到子 agent 再切回来，输入框草稿与滚动位置都还在。
            */}
                <SessionTabs
                  client={client}
                  // 新会话还没有 id：既没有子 run，也没有可查的运行记录
                  conversationId={isNew ? undefined : conversationId}
                  activeTab={activeSessionTab}
                  onTabChange={setActiveSessionTab}
                >
                  <div className="flex min-h-0 flex-1 flex-col gap-2">
                    {/* 消息列表自身不画外框：白纸已经把这一栏与画布分开，气泡 / 工具卡各自带层次，
                        再给列表加边框只会把界面切成一块块 */}
                    <Conversation
                      // `@container`：右侧指示器的预览卡按会话栏宽度收口（`100cqw`）
                      className="@container min-h-0 flex-1"
                      /**
                       * 只有**流式输出**才用平滑跟随；其余内容长高一律瞬间到位。
                       *
                       * 为什么：`use-stick-to-bottom` 只在**第一次**长高时用 `initial`，之后都用 `resize`。
                       * 而挂载时这里已经渲染着“正在加载会话历史…”，所以历史到达算**第二次**长高 ——
                       * 默认的 `resize="smooth"` 会在那一刻起一段弹簧动画（看起来就是"进会话后自己滑到底"）。
                       * `initial="instant"` 管不到它，必须让非流式的 `resize` 也是 instant。
                       */
                      resize={streaming && !loading ? 'smooth' : 'instant'}
                    >
                      {/* 覆盖 ai-elements 的 `gap-8 p-4`：管理台是**高密度工作台**，
                      消息间距按**轮**拉开到 20px（一轮内部的缩进 / 卡片仍各收一层）——
                      12px 时上下两轮会糊成一段，读起来像文档而不是对话。
                      `max-w-4xl`：白纸最宽可到 1000px+，正文铺满一行会让眼睛来回扫；
                      限宽后消息列与输入框同宽、居中，宽屏下也不会"文字从左墙贴到右墙" */}
                      <ConversationAutoScroll trigger={lastUserMessageId} />
                      <ConversationContent
                        // 右侧给指示器留 48px（右边距 16 + tick 20 + 12 间隙），窄栏正文不从 mark 下面穿过去
                        className={cn(
                          'mx-auto w-full max-w-4xl gap-5 px-4 py-4 sm:px-6',
                          turns.length >= 2 && 'sm:pr-12',
                        )}
                      >
                        {loading && messageStates.length === 0 ? (
                          <p className="p-3 text-xs text-muted-foreground">正在加载会话历史…</p>
                        ) : messageStates.length === 0 && viewMessages.length > 0 ? (
                          <p className="p-3 text-xs text-muted-foreground">正在整理会话…</p>
                        ) : messageStates.length === 0 ? (
                          <ConversationEmptyState className="gap-4">
                            <span className="grid size-11 place-items-center rounded-2xl bg-brand/10 text-brand">
                              <BotIcon className="size-5" />
                            </span>
                            <div className="space-y-1.5">
                              <h3 className="font-heading text-base font-medium tracking-tight">
                                {isNew ? '问点什么' : '这个会话还没有内容'}
                              </h3>
                              <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
                                试着问「最近有哪些待办」，或让它「分步整理一份待办周报」——它会自己规划、必要时造一个子助手
                              </p>
                            </div>
                          </ConversationEmptyState>
                        ) : (
                          turns.map((turn, turnIndex) => (
                            // 一轮一个容器：既是正文的分组，也是右侧指示器的锚点
                            // （`data-turn-index` 与 mark 一一对应，点击时按它定位）
                            <div
                              key={turn.key}
                              className="flex flex-col gap-5"
                              data-turn-index={turnIndex}
                              data-turn-key={turn.key}
                            >
                              {turn.messages.map((message) => {
                                // 只给"真的用得上"的行挂回调：其余行拿到稳定的 undefined，memo 才不会每帧失效
                                const needsPlan = message.plan !== null
                                const needsPreview = message.files.length > 0
                                const needsQuestion = message.units.some(
                                  (unit) => unit.kind === 'question',
                                )
                                // 「完成卡」（notice）也算子助手卡：两张卡的入口都要切 tab，不跳子会话路由
                                const needsSubAgent = message.units.some(
                                  (unit) => unit.kind === 'sub-agent' || unit.kind === 'notice',
                                )
                                return (
                                  <ChatMessage
                                    key={message.id}
                                    message={message}
                                    streaming={streaming}
                                    {...(needsPlan ? { onOpenPlan: openPlanPanel } : {})}
                                    {...(needsPreview
                                      ? { onPreviewImage: previewAttachments }
                                      : {})}
                                    {...(needsQuestion
                                      ? { onAnswerQuestions: answerQuestions }
                                      : {})}
                                    // 子助手卡的「查看过程」= 切到它在主区顶部的 tab（不再跳子会话路由）
                                    {...(needsSubAgent ? { onOpenSubAgent: openSubAgentTab } : {})}
                                    // 计划卡 / 问题卡固定在输入框上方，消息流里不再重复
                                    showTrailingCards={false}
                                  />
                                )
                              })}
                            </div>
                          ))
                        )}
                      </ConversationContent>
                      {/* 右侧轮次指示器：替代原来的用户气泡吸顶（≥2 轮、非手机才出现） */}
                      <TurnNavigator turns={turns} />
                      <ConversationScrollButton />
                    </Conversation>

                    {/* 输入框上方的常驻 dock：运行状态 / 当前任务进度 / 待回答的问题。
                放在 Conversation 外面，所以不会被消息列表滚走；问题卡永远贴着输入框。 */}
                    {/*
                    `shrink-0` 只在 ≥lg 保留（桌面尺寸下余量充足，行为与原来一致）：
                    <1024 的高度可能被键盘 / 横屏压得很矮，而这一块最高能到 55vh —— 它若
                    不可压缩，flex 只能把**输入区**（最后一个子项）挤出可视区。放开收缩后
                    优先级变成「消息列表先让位 → dock 自己滚动 → 输入区始终在底部」。
                    390 竖屏没有溢出，所以外观不变；这是给"矮视口"兜底的结构，不是尺寸调整。
                  */}
                    <div className="mx-auto flex max-h-[55vh] min-h-0 w-full max-w-4xl flex-col gap-2 overflow-y-auto px-4 sm:px-6 lg:shrink-0">
                      {isSubConversation ? (
                        <div className="rounded-lg border border-border bg-surface-2 px-3 py-2 text-xs text-muted-foreground">
                          这是子助手产生的子会话，只读展示；要让它继续工作，请回到父会话重新委派。
                          {rootConversationId ? (
                            <Link
                              href={conversationPath(rootConversationId)}
                              className="ml-1 text-primary hover:underline"
                            >
                              返回父会话
                            </Link>
                          ) : null}
                        </div>
                      ) : null}
                      <RunActivity
                        messages={viewMessages}
                        status={busy ? 'streaming' : status}
                        activeSubAgentName={activeSubAgentName}
                        settledRunIds={settledSubAgentRunIds}
                      />
                      {conversationPlan ? (
                        <PlanSummaryCard
                          plan={conversationPlan.current.plan}
                          onOpen={() => focusRightPanel('plan')}
                        />
                      ) : null}
                      {activeQuestion ? (
                        <QuestionCard data={activeQuestion} onSubmit={answerQuestions} />
                      ) : null}
                    </div>

                    <div
                      className={
                        isSubConversation ? 'hidden' : 'mx-auto w-full max-w-4xl px-4 pb-3 sm:px-6'
                      }
                    >
                      {composer}
                    </div>
                  </div>
                </SessionTabs>
              </div>
            </div>
          </ResizablePanel>

          {panelOpen && !isMobile ? (
            <>
              {/*
              分隔条：**画一条发丝线**（2026-12-03 晚改）。
              原先这里是透明的：右栏白底、对话区是灰底画布，白与灰本来就分得开。
              画布留白去掉之后两边都是纸色，不画线就并成一整片了 —— 这条线现在同时是
              "边界"与"可拖拽"的提示（悬停 / 拖动时亮主色）。
            */}
              <ResizableHandle className="bg-border transition-colors data-[separator=hover]:bg-primary/60 data-[separator=active]:bg-primary" />
              <ResizablePanel
                defaultSize={PANEL_WIDTH.default}
                minSize={PANEL_WIDTH.min}
                maxSize={PANEL_WIDTH.max}
                className="h-full"
                // 同左栏：系统指令快照 / 文件树都可能很长，必须把可滚动溢出从根滚动区隔离出去
                style={{ overflow: 'hidden', contain: 'paint' }}
              >
                <ConversationRightPanel
                  client={client}
                  // 新会话还没有 id：技能 / 任务 / 文件给空态（系统指令在页头弹窗里看静态定义）
                  conversationId={isNew ? undefined : conversationId}
                  // 技能 tab 从消息 parts 里取"激活过什么"：实时更新，不额外拉时间线
                  messages={viewMessages}
                  // 当前计划：任务 tab 与消息里的紧凑卡同源（会话页算好传进来）
                  plan={conversationPlan}
                  files={conversationQuery.data?.aiFiles ?? []}
                  // 主区切到哪个子助手，右栏就换成它的旁证（任务目标 + 清单 / 技能）
                  activeRunId={activeSessionTab === MAIN_SESSION_TAB ? null : activeSessionTab}
                  focus={panelFocus}
                />
              </ResizablePanel>
            </>
          ) : null}
        </ResizablePanelGroup>
      )}

      {/* 手机端右栏：全屏 Sheet，不参与桌面分栏（否则会把对话区挤没） */}
      {isMobile ? (
        <Sheet open={mobilePanelOpen} onOpenChange={setMobilePanelOpen}>
          <SheetContent
            side="right"
            // `gap-0`：上面那条标题栏自带 `border-b`，SheetContent 默认的 `gap-4` 会在
            // 发丝线与面板内容之间留出 16px 空档（这段壳只在手机分支里，桌面右栏走分栏）
            className="flex w-full max-w-none flex-col gap-0 p-0 data-[side=right]:w-full data-[side=right]:max-w-none data-[side=right]:sm:max-w-none"
            style={{ width: '100%', maxWidth: 'none', height: '100dvh' }}
          >
            {/*
              手机端右栏给一条**可见的窄标题栏**（桌面分栏里没有这层壳，不受影响）：
              Sheet 的关闭键是绝对定位在右上角（`top-3 right-3`）的，而右栏内容自己占满
              整块面板（桌面分栏里没有这层壳）—— 标题栏 `sr-only` 时关闭键会直接压在内容上，
              误点一下就关了面板。留出这一行，关闭键有了独立落点，内容也从它下面开始。
              这里**不用 `SheetHeader`**：它自带 `sticky z-20`，而关闭键是 `z-auto` 的
              绝对定位元素 —— 会被标题栏的底色压在下面，看不见也点不到。
            */}
            <div className="shrink-0 border-b border-border px-4 py-3">
              <SheetTitle>会话详情</SheetTitle>
            </div>
            <div className="min-h-0 flex-1 overflow-hidden p-2">
              <ConversationRightPanel
                client={client}
                conversationId={isNew ? undefined : conversationId}
                messages={viewMessages}
                plan={conversationPlan}
                files={conversationQuery.data?.aiFiles ?? []}
                activeRunId={activeSessionTab === MAIN_SESSION_TAB ? null : activeSessionTab}
                focus={panelFocus}
              />
            </div>
          </SheetContent>
        </Sheet>
      ) : null}

      {/* 附件查看器：挂在会话页最外层，全局只有一个实例 */}
      {lightbox.lightbox}
    </>
  )
}

const QueuedRuns = ({
  items,
  editingId,
  onEdit,
  onRemove,
}: {
  items: AgentRunQueueItemModel[]
  editingId: string | null
  onEdit: (item: AgentRunQueueItemModel) => void
  onRemove: (item: AgentRunQueueItemModel) => void | Promise<void>
}): React.JSX.Element | null => {
  const controller = usePromptInputController()
  if (items.length === 0) return null
  return (
    <div className="mb-2 space-y-1 rounded-lg border border-border bg-surface-2 px-2 py-1.5">
      <div className="text-xs font-medium text-muted-foreground">待执行队列</div>
      {items.map((item, index) => (
        <div key={item.id} className="flex items-center gap-2 text-xs">
          <span className="w-4 text-muted-foreground">{index + 1}</span>
          {item.source === 'user' ? (
            <button
              type="button"
              // 手机点它就是"把这条排队消息拉回输入框编辑"：纯文字行只有 ~18px 高，
              // 补一节纵向内边距抬到 ~32px；lg 起 py-0 还原桌面行高
              className={`min-w-0 flex-1 truncate py-1.5 text-left hover:underline lg:py-0 ${
                editingId === item.id ? 'text-primary' : ''
              }`}
              onClick={() => {
                onEdit(item)
                controller.textInput.setInput(item.message ?? '')
              }}
            >
              {item.message}
            </button>
          ) : (
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              子 agent「{item.subAgentName ?? '未知'}」完成，等待处理
            </span>
          )}
          {item.source === 'user' ? (
            <Button
              variant="ghost"
              size="icon"
              // 排队卡里唯一的图标键：手机上 24px 太小，base 给 32px；lg 起 size-6 还原
              className="size-8 shrink-0 lg:size-6"
              aria-label="删除排队消息"
              onClick={() => {
                void onRemove(item)
              }}
            >
              <Trash2Icon className="size-4 lg:size-3.5" />
            </Button>
          ) : null}
        </div>
      ))}
    </div>
  )
}

/**
 * 会话栏收起后的三个导航图标：展开会话栏 / 返回管理台 / 新建会话。
 *
 * 两处共用：常规会话的页头（标题左边）与空会话的左上角悬浮位 —— 空会话那一屏没有页头，
 * 收起之后如果不给这组图标，就既回不去管理台、也展不开会话栏。
 */
function CollapsedNav({ onExpand }: { onExpand: () => void }) {
  return (
    <>
      <Button
        variant="ghost"
        size="icon-sm"
        className="size-7 shrink-0"
        onClick={onExpand}
        title="展开会话栏"
        aria-label="展开会话栏"
      >
        <PanelLeftOpenIcon className="size-4" />
      </Button>
      <BackToAdmin className="size-7 shrink-0" />
      <Button
        variant="ghost"
        size="icon-sm"
        className="size-7 shrink-0"
        nativeButton={false}
        render={
          <Link href={newConversationPath()} title="新建会话" aria-label="新建会话">
            <PlusIcon className="size-4" />
          </Link>
        }
      />
    </>
  )
}
