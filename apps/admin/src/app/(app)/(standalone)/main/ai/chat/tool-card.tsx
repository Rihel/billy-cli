'use client'

import { useEffect, useState } from 'react'
import { getToolName } from 'ai'
// ai-elements 组件**走子路径且带扩展名**（不进 barrel：体积大、按需引入，见 docs/design/ai-agent.md §1）
import {
  Tool,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
} from '@repo/ui/components/ai-elements/tool.tsx'
import type { ToolPart } from '@repo/ui/components/ai-elements/tool.tsx'
import type { ToolEventPart } from '@repo/shared'
import { durationText } from './format'
import { useElapsedSeconds } from './use-elapsed'
import { ToolEventsBody } from './tool-event'
import { skillWriteOf } from './skill-tool'
import { SkillToolSummary } from './skill-tool-summary'

/**
 * 工具卡：一次工具调用画成一张卡 —— 头部七态徽标 + 入参出参 + 自定义事件。
 *
 * **为什么受控**（而不是用 `Tool` 的 `defaultOpen`）：自定义事件是**过程**，越早看见越好，
 * 但事件必然晚于工具卡本身到达 —— 非受控的 `defaultOpen` 只在挂载那一刻生效，
 * 卡片挂载之后事件再流进来也不会展开，这个能力就白做了。
 *
 * 两条自我约束：
 * - **用户手动优先**：用户一旦自己开合过，就彻底不再自动展开（别跟用户的手打架）；
 * - **只在流式期间自动展开**：`streaming` 是会话级的"这一轮还在跑"，历史 / 重放不该抢用户的视图。
 *
 * 刻意**不做**"必须亲眼看见事件数 0 → 正"的过渡判定：工具卡与它首批事件可能落在同一批
 * state 更新里（React 批处理），卡片一挂载就带着事件 —— 那种情况同样要展开。
 */

/** 自动展开的判据（纯函数，可单测）：**有事件**、且**用户没自己动过手** */
export const shouldAutoOpen = (hasEvents: boolean, userToggled: boolean): boolean =>
  hasEvents && !userToggled

/**
 * 从工具入参里取"为什么调它"（模型每次调用都必须写，由服务端引擎强制，见设计 §5.18）。
 *
 * 入参可能还没有（调用进行中）/ 结构异常（模型乱写）/ 字段缺失 —— 一律返回 null 让调用方不渲染，
 * 前端**不因为展示位而抛错**（工具卡是过程视图，缺一行比白屏好）。
 */
export const toolCallReason = (input: unknown): string | null => {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null
  const value = (input as Record<string, unknown>).reason
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * 卡片标题右侧的**只读细节**：让不同工具在折叠态也能区分（跑了什么命令 / 哪个文件 / 哪个域名）。
 *
 * 全部按"字段存在且非空"取值，取不到就返回 undefined（不为了展示位伪造内容）。
 */
export const toolHeaderDetail = (toolName: string, input: unknown): string | undefined => {
  if (!input || typeof input !== 'object') return undefined
  const record = input as Record<string, unknown>
  const text = (key: string): string | undefined => {
    const value = record[key]
    return typeof value === 'string' && value.trim() ? value.trim() : undefined
  }
  const command = text('command')
  // bash 只显示命令：没有命令就不给细节（不能拿别的字段凑）
  if (toolName === 'bash') return command
  const path = text('path') ?? text('filePath') ?? text('pathPrefix') ?? text('prefix')
  if (path) return path
  const url = text('url')
  if (url) {
    try {
      return new URL(url).host
    } catch {
      return url
    }
  }
  const taskId = text('taskId')
  if (taskId) return taskId.slice(0, 8)
  return text('query')
}

export interface ToolCardProps {
  /** 工具 part（AI SDK 的 `dynamic-tool` 形态，调用中 / 有出参 / 出错都在里面） */
  part: ToolPart
  /** 这次工具调用发的事件（没有事件时传空数组） */
  events: ToolEventPart[]
  /** 初始是否展开（计划类工具按既有口径默认展开） */
  defaultOpen: boolean
  /** 所属这一轮是否还在流式输出 */
  streaming: boolean
  /**
   * 这次调用的耗时（毫秒）—— **历史回放**时由时间线提供（服务端审计量的真实值）。
   * 实时那条流里没有这个字段，留空由本组件自己计时（挂载 → 结束）。
   */
  durationMs?: number
}

export function ToolCard({ part, events, defaultOpen, streaming, durationMs }: ToolCardProps) {
  const [open, setOpen] = useState(defaultOpen)
  /** 用户是否自己动过手：动过之后就不再自动展开 */
  const [userToggled, setUserToggled] = useState(false)
  const eventCount = events.length

  /**
   * **实时耗时**（用户要求"工具条显示耗时"）：从卡片出现（= 这次调用开始流给我们）到拿到结果。
   *
   * 口径分两种：
   * - 有 `durationMs`（服务端审计量的真实耗时，历史回放）：原样显示 `1.2s`，不自己算；
   * - 运行中：按**整秒**跳（`useElapsedSeconds`，秒边界翻字），不是每 500ms 抖一下 ——
   *   半秒采样 + 一位小数会得到 0ms → 500ms → 1s → 1.5s 这种不齐的节奏（用户反馈"怪怪的"）。
   */
  const isFinished = part.state === 'output-available' || part.state === 'output-error'
  const liveSeconds = useElapsedSeconds(durationMs === undefined && !isFinished)
  const durationLabel =
    durationMs !== undefined
      ? durationText(durationMs)
      : liveSeconds === null
        ? undefined
        : `${liveSeconds}s`

  useEffect(() => {
    if (!streaming) return
    if (!shouldAutoOpen(eventCount > 0, userToggled)) return
    setOpen(true)
  }, [streaming, eventCount, userToggled])

  const toolName = getToolName(part)
  const reason = toolCallReason(part.input)
  const detail = toolHeaderDetail(toolName, part.input)
  /**
   * `skill-save` / `skill-import` 用一张"技能写入"卡代替原始入参 / 出参：
   * 入参里常常是几千字正文，铺成 JSON 既难读又占地方；内容的细读交给右侧抽屉。
   */
  const skillWrite = skillWriteOf(part)

  return (
    <Tool
      // 工具卡是**过程卡片**：整张收成 `rounded-lg` 白卡 + 一条灰标题栏（见 `ToolHeader`）。
      // 消息区现在是一张白纸，纯白卡贴在白纸上只剩一条描边；标题栏那一档面色差
      // 让它一眼是"一次工具调用"，而不是正文里的一段灰字。
      className="mb-2 overflow-hidden rounded-lg border border-border/60 bg-card"
      open={open}
      onOpenChange={(next) => {
        // 记下"用户动过手"：从此以后自动展开让位，只认用户的选择
        setUserToggled(true)
        setOpen(next)
      }}
    >
      <ToolHeader
        type="dynamic-tool"
        state={part.state}
        toolName={toolName}
        className="bg-surface-2 px-4 py-2 transition-colors hover:bg-surface-3/70"
        meta={durationLabel}
        detail={detail}
      />
      {/* 「为什么」放在头部正下方：不展开也能看到，比折进入参 JSON 更符合"先看动机" */}
      {reason && (
        /*
          内边距与标题栏同一档（12px），并留出上下的呼吸：贴着卡片边和标题栏时，
          「为什么」会看着像卡片边框的一部分，而不是一条说明（2026-11-21 反馈）。
        */
        <p className="px-4 pt-1.5 pb-3 text-xs leading-5 text-muted-foreground line-clamp-2">
          <span className="font-medium">为什么：</span>
          {reason}
        </p>
      )}
      <ToolContent className="space-y-2 p-3.5">
        {/*
          "为什么"放在**卡片头部之下、入参之上**：它是这次调用的动机（模型自述的目的），
          比入参更该先被扫到；折进「入参」的 JSON 里就等于没做这个特性。
          放在 `ToolContent` 内是为了跟着展开态走（与入参出参同一层），只读一行、不参与交互。
        */}
        {skillWrite ? (
          <SkillToolSummary part={part} />
        ) : (
          <ToolInput input={part.input} className="space-y-1" />
        )}
        {part.state === 'output-available' && !skillWrite && (
          <ToolOutput output={part.output} errorText={undefined} className="space-y-1" />
        )}
        {part.state === 'output-error' && (
          <ToolOutput output={undefined} errorText={part.errorText} className="space-y-1" />
        )}
        <ToolEventsBody toolKey={toolName} parts={events} />
      </ToolContent>
    </Tool>
  )
}
