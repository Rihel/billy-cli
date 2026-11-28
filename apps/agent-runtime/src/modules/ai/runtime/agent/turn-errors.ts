import { AppError } from '@repo/kits'
import {
  AgentFailedError,
  ProviderAuthFailedError,
  ProviderRateLimitedError,
} from '../../foundation/errors.js'

/**
 * 上游错误分类：鉴权失败 / 限流 单独成码，其余归通用失败。
 *
 * **我们自己抛的业务错（`AppError` 家族）原样返回**（踩过）：早先这里无条件包一层
 * `AgentFailedError`，于是 3402「模型已禁用」/3406「还没配模型」这些**明确、可行动**的错误码
 * 全被降级成 3302「AI 回复失败」—— 前端只能显示一句泛泛的失败，
 * "去后台启用模型"这种修复动作就传递不出去（错误码的意义正在于此）。
 */
export const classifyModelError = (error: unknown): Error => {
  if (error instanceof AppError) return error
  const raw = error instanceof Error ? error.message : String(error)
  const lower = raw.toLowerCase()
  if (
    lower.includes('401') ||
    lower.includes('unauthorized') ||
    lower.includes('invalid api key') ||
    lower.includes('incorrect api key')
  ) {
    return new ProviderAuthFailedError(raw)
  }
  if (
    lower.includes('429') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests')
  ) {
    return new ProviderRateLimitedError(raw)
  }
  return new AgentFailedError(raw)
}
