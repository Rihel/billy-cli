import { AppError } from '@repo/kits'
import { AppErrorCodes } from '@repo/shared'
import type { AgentRuntimeEnvelope } from '../../foundation/envelope.js'
import type {
  AnyToolSpec,
  ToolCaller,
  ToolCallerIdentity,
  ToolClock,
  ToolScopeValue,
} from './tools.types.js'

// ── 时钟 ────────────────────────────────────────────────────────────────

/** 系统时钟（生产装配用它；测试给固定值） */
export const systemToolClock: ToolClock = { now: () => Date.now() }

// ── 参数定义 → JSON Schema ──────────────────────────────────────────────

/**
 * 参数定义 → JSON Schema（后台页**只读展示** + 模型侧数据结构的镜像：让管理员看到"模型眼里的入参长什么样"）。
 *
 * 刻意取 `modelParams`（`params` + 引擎注入的必填 `reason`，见下文的 caller 映射）：
 * 后台展示必须与模型实际拿到的那一份一致，否则"入参定义"这一栏会少一个必填字段，管理员无从解释
 * "模型为什么被要求写 reason"。`modelParams` 缺失（测试替身）时回落到 `params`。
 *
 * 转不出来不抛错：自定义 schema 转不出来只影响展示位，不该让整个后台页失败。
 */
export const toJsonSchema = (spec: AnyToolSpec): Record<string, unknown> | null => {
  try {
    const schema = (spec.modelParams ?? spec.params) as unknown as {
      toJSONSchema?: () => Record<string, unknown>
    }
    return typeof schema.toJSONSchema === 'function' ? schema.toJSONSchema() : null
  } catch {
    return null
  }
}

// ── 运行时信封 → 调用方 ─────────────────────────────────────────────────

/**
 * 运行时信封 → 工具调用方（设计 §5.7）。
 *
 * 纯映射：作用域判定、限流主体、审计字段都读它的结果。
 * 没有信封时返回 `null`（由 `scope` 插件给 forbidden 结论，**不伪造身份**）。
 */
export const toCaller = (envelope: AgentRuntimeEnvelope | null): ToolCaller | null => {
  if (!envelope) return null
  return {
    conversationId: envelope.conversationId,
    workspaceConversationId: envelope.workspaceConversationId ?? envelope.conversationId,
    runId: envelope.parentRunId,
    userId: envelope.triggeredBy,
    isAdmin: envelope.isAdmin,
    agentKey: envelope.agentKey,
    // 作用域按**根 agent** 判：子 agent 沿用父的判定
    rootAgentKey: envelope.rootAgentKey,
    depth: envelope.depth,
  }
}

// ── 作用域判定 ──────────────────────────────────────────────────────────

/**
 * 作用域判定（纯函数，设计见 `docs/design/ai-agent-tool-engine.md` §5.7）。
 *
 * 两处共用，判据只能有一份：
 * - **装配期**：`ToolRegistry.authorized()` 用它把工具面里"这次身份根本用不上"的工具去掉；
 * - **调用期**：`ScopePlugin` 用它兜第二层（装配漏了、或工具面被缓存复用）。
 *
 * 为什么装配期要先过滤：留一个"看得见、点就拒"的工具，模型会反复去试，
 * 提示词里也多一条噪音。**没授权的工具该根本不出现**，拒绝只当兜底。
 */
export const scopeAllows = (
  scope: ToolScopeValue,
  allowedAgents: readonly string[],
  caller: ToolCallerIdentity,
): boolean => {
  switch (scope) {
    case 'all':
      return true
    case 'admin':
      return caller.isAdmin
    case 'user':
      return !caller.isAdmin
    case 'agent':
      return allowedAgents.includes(caller.rootAgentKey)
  }
}

// ── 配置错误 ────────────────────────────────────────────────────────────

/** 工具不存在或未注册（配置接口用的错误码，见设计 §5.5） */
export class ToolNotRegisteredError extends AppError {
  readonly code = AppErrorCodes.ToolNotRegistered
  constructor(readonly toolKey: string) {
    super(`工具不存在或未注册: ${toolKey}`)
  }
}

/** 配置值不合法（写入前过不了 `spec.config` / `spec.secrets`） */
export class ToolConfigInvalidError extends AppError {
  readonly code = AppErrorCodes.ToolConfigInvalid
  constructor(readonly reason: string) {
    super(`工具配置不合法: ${reason}`)
  }
}
