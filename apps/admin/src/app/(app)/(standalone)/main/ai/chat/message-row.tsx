'use client'

import { memo, useMemo } from 'react'
import { DatabaseIcon } from 'lucide-react'
import { PromptAttachments, cn } from '@repo/ui'
import type { PromptAttachmentItem } from '@repo/ui'
import {
  Message,
  MessageActions,
  MessageContent,
  MessageResponse,
} from '@repo/ui/components/ai-elements/message.tsx'
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from '@repo/ui/components/ai-elements/reasoning.tsx'
import { Shimmer } from '@repo/ui/components/ai-elements/shimmer.tsx'
import { ToolCard } from './tool-card'
import { ToolEventCard, ToolEventsBody } from './tool-event'
import { QuestionCard, type AnswerQuestionsInput } from './question-card'
import { MessageCopyMenu } from './message-copy'
import { PlanSummaryCard } from './plan-summary-card'
import { ContextSummaryCard } from './context-summary-card'
import { SubAgentCard } from './sub-agent-card'
import { SubAgentCompletedCard } from './sub-agent-completed-card'
import { mergeSubAgent } from './sub-agent-live'
import { UserMessageText } from './user-message-text'
import { cacheHitPercentText, exactNumberText, tokenText, totalTokensOf } from './format'
import type { ChatMessageState, ChatUnit } from './chat-session'
import { useLiveSubAgent } from './chat-session'
import { useElapsedSeconds } from './use-elapsed'

/**
 * 一条消息：**直接渲染归约好的单元**，不在渲染期扫 parts。
 *
 * 2026-11-03 之前这里是"按 parts 渲染"：每帧都要扫 4–6 遍 parts（计划收集 / 事件分桶 /
 * 子助手收集 / 委派去重）并生成同样长度的 children 数组。parts 里绝大多数是数据块
 * （子助手增量、状态、用量），一条消息能到数万条 —— 页面因此卡死。
 *
 * 现在：parts → `ChatUnit[]` 的归约在 `chat-session.ts` 里按 type 增量完成，组件只吃单元。
 * 行级 `memo`：消息状态对象没变（没新内容）就不重渲染；子助手卡自己订阅实时数据，
 * 所以实时增量不会让整行（更不会让整个列表）重渲染。
 */

/** 附件信息 → `PromptAttachments` 需要的形状（地址由组件按 `storageKey` 现签） */
const toAttachmentItems = (
  files: ChatMessageState['files'],
  messageId: string,
): PromptAttachmentItem[] =>
  files.map((file, index) => {
    const item: PromptAttachmentItem = {
      key: file.key ?? `${messageId}-file-${index}`,
      filename: file.filename ?? '未命名文件',
      mediaType: file.mediaType ?? '',
    }
    if (file.bytes !== undefined) item.bytes = file.bytes
    if (file.url) item.previewUrl = file.url
    else if (file.key) item.storageKey = file.key
    return item
  })

/** 子助手单元：快照（来自 part）打底，实时数据覆盖（实时更全、更新） */
function SubAgentUnit({
  runId,
  snapshot,
  onOpen,
}: {
  runId: string
  snapshot: Parameters<typeof mergeSubAgent>[0]
  /** 切到该子 agent 的 tab（主区顶部 tab 条）：从会话页一路透下来，缺省时卡片退回跳子会话路由 */
  onOpen?: (runId: string) => void
}) {
  const live = useLiveSubAgent(runId)
  return <SubAgentCard agent={mergeSubAgent(snapshot, live)} {...(onOpen ? { onOpen } : {})} />
}

/** 一个渲染单元 → 一个可见块 */
function ChatUnitView({
  unit,
  streaming,
  showTrailingCards,
  ownedToolCalls,
  isUser,
  onAnswerQuestions,
  onOpenSubAgent,
}: {
  unit: ChatUnit
  streaming: boolean
  showTrailingCards: boolean
  /** 这一条消息里已有工具卡的 toolCallId：事件已被认领，不再单独成卡 */
  ownedToolCalls: ReadonlySet<string>
  isUser: boolean
  onAnswerQuestions?: (input: AnswerQuestionsInput) => Promise<void>
  onOpenSubAgent?: (runId: string) => void
}) {
  /**
   * 思考运行中按**整秒**跳动（与工具卡同一套计时口径：秒边界翻字，不每帧抖）。
   * 传给 `ReasoningTrigger` 的只有"运行中"这一种情况；结束时交回默认文案（"思考了 N 秒"）。
   */
  const thinkingSeconds = useElapsedSeconds(
    unit.kind === 'reasoning' && unit.streaming && streaming,
  )

  switch (unit.kind) {
    case 'text':
      // 用户消息保持纯文本（不走 Markdown：用户打什么就显示什么）
      // 手机上常贴整条命令 / 日志 / URL：`pre-wrap` 不会在长串内断行，窄屏会直接被气泡裁掉，
      // 所以 base 放开 `break-words`；桌面（lg 起）仍用 `break-normal`，与改动前逐像素一致。
      return isUser ? (
        <UserMessageText text={unit.text} />
      ) : (
        <MessageResponse isAnimating={streaming && unit.streaming}>{unit.text}</MessageResponse>
      )
    case 'reasoning':
      return (
        <Reasoning
          isStreaming={streaming && unit.streaming}
          {...(unit.durationMs !== undefined
            ? {
                // 与实时收尾同一口径（`Reasoning` 内部也是 ceil）：历史与当场看到的秒数不该差一秒
                duration: Math.max(1, Math.ceil(unit.durationMs / 1000)),
              }
            : {})}
        >
          <ReasoningTrigger
            {...(streaming && unit.streaming && thinkingSeconds !== null
              ? {
                  getThinkingMessage: () => (
                    <Shimmer duration={1}>{`思考中… ${thinkingSeconds}s`}</Shimmer>
                  ),
                }
              : {})}
          />
          <ReasoningContent>{unit.text}</ReasoningContent>
        </Reasoning>
      )
    case 'summary':
      return <ContextSummaryCard text={unit.text} covers={unit.covers} />
    case 'tool':
      // 委派 / 计划 / 问答工具由对应的卡片代表；它们发出的事件仍要看得见
      if (unit.delegated || unit.hidden) {
        return unit.events.length > 0 ? (
          <ToolEventsBody toolKey={unit.part.toolName} parts={unit.events} />
        ) : null
      }
      return (
        <ToolCard
          part={
            {
              type: 'dynamic-tool',
              toolName: unit.part.toolName,
              toolCallId: unit.part.toolCallId,
              state: unit.part.state,
              input: unit.part.input,
              output: unit.part.output,
              ...(unit.part.errorText ? { errorText: unit.part.errorText } : {}),
            } as never
          }
          events={unit.events}
          defaultOpen={false}
          streaming={streaming}
          {...(unit.part.durationMs !== undefined ? { durationMs: unit.part.durationMs } : {})}
        />
      )
    case 'question':
      // 待回答的问题卡固定在输入框上方（dock），消息流里不再重复；已回答的留在原位当记录
      if (unit.data.resumed !== true && !showTrailingCards) return null
      return (
        <QuestionCard
          data={unit.data}
          {...(onAnswerQuestions ? { onSubmit: onAnswerQuestions } : {})}
        />
      )
    case 'sub-agent':
      return (
        <SubAgentUnit
          runId={unit.runId}
          snapshot={unit.snapshot}
          {...(onOpenSubAgent ? { onOpen: onOpenSubAgent } : {})}
        />
      )
    case 'notice':
      // 完成卡也是子助手卡：父会话里点它应该切到上方 tab，而不是跳子会话路由
      return (
        <SubAgentCompletedCard
          data={unit.data}
          {...(onOpenSubAgent ? { onOpen: onOpenSubAgent } : {})}
        />
      )
    case 'event': {
      const owner = unit.part.data.toolCallId
      if (owner && ownedToolCalls.has(owner)) return null
      return <ToolEventCard part={unit.part} />
    }
    case 'unknown':
      // 未知 part 类型显式露出来：协议演进时"看得见"比"静默丢掉"好排障
      return (
        <span className="text-xs text-muted-foreground">
          <span className="rounded-md border px-1.5 py-0.5">{unit.partType}</span>
        </span>
      )
    default:
      return null
  }
}

export interface ChatMessageProps {
  message: ChatMessageState
  streaming: boolean
  onOpenPlan?: () => void
  onPreviewImage?: (items: readonly PromptAttachmentItem[], index: number) => void
  onAnswerQuestions?: (input: AnswerQuestionsInput) => Promise<void>
  /**
   * 子助手卡的「查看过程」：切到主区顶部对应的子 agent tab。
   * 不传（比如子 agent tab 自己的内容里再嵌套委派）时，卡片退回跳子会话路由。
   */
  onOpenSubAgent?: (runId: string) => void
  /**
   * 是否渲染"计划卡 / 问题卡"这类悬浮卡：会话主区关掉（固定在输入框上方），
   * 子 agent tab 的完整过程保留默认的 true。
   */
  showTrailingCards?: boolean
}

export const ChatMessage = memo(function ChatMessage({
  message,
  streaming,
  onOpenPlan,
  onPreviewImage,
  onAnswerQuestions,
  onOpenSubAgent,
  showTrailingCards = true,
}: ChatMessageProps) {
  const isUser = message.role === 'user'
  const attachments = toAttachmentItems(message.files, message.id)

  /**
   * 本轮消耗（只给助手消息）：`35K tok`，悬停看精确值与缓存命中。
   *
   * 取**消息自己**的用量块，不是会话累计 —— 这条回复花了多少，就该显示在它下面。
   * provider 没上报 token 时整块不渲染（不显示 `0 tok` / `— tok`）。
   */
  const turnUsage = useMemo(() => {
    if (isUser) return null
    const total = totalTokensOf(message.usage)
    if (total === null) return null
    return {
      value: `${tokenText(total)} tok`,
      exact: `${exactNumberText(total) ?? String(total)} tok`,
    }
  }, [isUser, message.usage])

  const turnUsageTitle = useMemo(() => {
    if (!turnUsage) return undefined
    const hit = cacheHitPercentText(message.usage)
    return hit ? `本轮 ${turnUsage.exact} · 缓存命中 ${hit}` : `本轮 ${turnUsage.exact}`
  }, [message.usage, turnUsage])
  const ownedToolCalls = useMemo(() => {
    const owned = new Set<string>()
    for (const unit of message.units) {
      if (unit.kind === 'tool') owned.add(unit.part.toolCallId)
    }
    return owned
  }, [message.units])

  return (
    <Message from={message.role} className="max-w-full gap-1.5">
      <MessageContent
        className={cn(
          'gap-1.5 group-[.is-user]:px-3 group-[.is-user]:py-2',
          // 助手侧内容铺满整行（工具条 / 子助手卡 / 事件条都是整行的条）
          !isUser && 'w-full',
        )}
      >
        {message.files.length > 0 ? (
          <PromptAttachments items={attachments} {...(onPreviewImage ? { onPreviewImage } : {})} />
        ) : null}
        {message.units.map((unit) => (
          <ChatUnitView
            key={unit.key}
            unit={unit}
            streaming={streaming}
            showTrailingCards={showTrailingCards}
            ownedToolCalls={ownedToolCalls}
            isUser={isUser}
            {...(onAnswerQuestions ? { onAnswerQuestions } : {})}
            {...(onOpenSubAgent ? { onOpenSubAgent } : {})}
          />
        ))}
        {message.plan && showTrailingCards ? (
          <PlanSummaryCard
            plan={message.plan.current.plan}
            {...(onOpenPlan ? { onOpen: onOpenPlan } : {})}
          />
        ) : null}
        {message.units.length === 0 && message.files.length === 0 && !streaming ? (
          <span className="text-xs text-muted-foreground">（空消息）</span>
        ) : null}
      </MessageContent>
      {/*
        **本轮消耗**放在这条回复自己的底部（参考 DSH，2026-12-04 用户口径）：
        回答"这一轮花了多少"必须先看到是哪一轮 —— 输入区那行只能表达"整个会话累计"。
        数据来自消息上的用量块（`data-step-usage` 每步更新、收尾 `data-run-usage` 覆盖），
        刷新后由 `history.ts` 从 runs 重建，不会丢。

        **常显**，不跟动作图标一起悬停淡入：用量是读的信息，不是操作；而且它必须能被"扫"
        （对比哪一轮贵），悬停才出现等于没有。
      */}
      <div className="flex w-full items-center gap-2">
        <MessageActions
          className={cn(
            // 触屏没有 hover：复制入口在手机上必须常显，否则永远点不到；
            // lg 起恢复「悬停淡入」（配合 focus-within 保留键盘可达），桌面观感不变。
            '-mt-1 transition-opacity focus-within:opacity-100 lg:opacity-0 lg:group-hover:opacity-100',
            isUser && 'justify-end',
          )}
        >
          <MessageCopyMenu message={message.source} />
        </MessageActions>
        {turnUsage ? (
          <span
            className="ml-auto flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground"
            title={turnUsageTitle}
          >
            <DatabaseIcon className="size-3" aria-hidden />
            <span className="tabular-nums">{turnUsage.value}</span>
          </span>
        ) : null}
      </div>
    </Message>
  )
})
