import { z } from 'zod'
import { BaseModelSchema } from './base.schema'
import { AuthUserSchema } from './auth.schema'
import { AdminSchema } from './admin.schema'
import {
  ThirdPartyIdentityType,
  ThirdPartyPlatformKey,
  ThirdPartyPlatformStatus,
} from '../dicts/third-party.dict'

export const ThirdPartyPlatformKeySchema = z.enum(
  ThirdPartyPlatformKey.values as unknown as [string, ...string[]],
)

export const ThirdPartyPlatformStatusSchema = z.enum(
  ThirdPartyPlatformStatus.values as unknown as [string, ...string[]],
)

export const ThirdPartyIdentityTypeSchema = z.enum(
  ThirdPartyIdentityType.values as unknown as [string, ...string[]],
)

/** 登录页可见平台（不含任何凭据信息） */
export const ThirdPartyLoginPlatformSchema = z.object({
  key: ThirdPartyPlatformKeySchema,
  name: z.string(),
})
export type ThirdPartyLoginPlatformModel = z.infer<typeof ThirdPartyLoginPlatformSchema>

export const ThirdPartyLoginPlatformListSchema = z.object({
  items: z.array(ThirdPartyLoginPlatformSchema),
})
export type ThirdPartyLoginPlatformListModel = z.infer<typeof ThirdPartyLoginPlatformListSchema>

/** 后台平台配置（只回 `hasSecret`，**绝不回 secret 或密文**） */
export const ThirdPartyPlatformModelSchema = BaseModelSchema.extend({
  key: ThirdPartyPlatformKeySchema,
  name: z.string(),
  provider: z.string(),
  clientId: z.string().nullable(),
  supportsUser: z.boolean(),
  supportsAdmin: z.boolean(),
  status: ThirdPartyPlatformStatusSchema,
  sort: z.number().int(),
  hasSecret: z.boolean(),
  /** 该平台的回调地址（由后端按配置拼出，供运维回填到第三方平台） */
  callbackUrl: z.string(),
})
export type ThirdPartyPlatformModel = z.infer<typeof ThirdPartyPlatformModelSchema>

/** 后台修改平台配置：省略的字段 = 不改；`clientSecret` 给空串 = 清空 */
export const ThirdPartyPlatformUpdateSchema = z.object({
  id: z.string(),
  clientId: z.string().nullable().optional(),
  clientSecret: z.string().optional(),
  supportsUser: z.boolean().optional(),
  supportsAdmin: z.boolean().optional(),
  status: ThirdPartyPlatformStatusSchema.optional(),
  sort: z.number().int().optional(),
})
export type ThirdPartyPlatformUpdateDto = z.infer<typeof ThirdPartyPlatformUpdateSchema>

/** 回调换登录态：一次性 ticket */
export const ThirdPartyExchangeSchema = z.object({
  ticket: z.string().min(1),
})
export type ThirdPartyExchangeDto = z.infer<typeof ThirdPartyExchangeSchema>

/**
 * 第三方账号没有邮箱时，由用户补充邮箱后完成建号。
 *
 * 安全口径：填的邮箱若已注册，**不自动绑定**（防账号接管），提示先去登录后绑定；
 * 只有未注册的邮箱才会用于新建账号。
 */
export const ThirdPartyCompleteEmailSchema = z.object({
  ticket: z.string().min(1),
  email: z.email(),
})
export type ThirdPartyCompleteEmailDto = z.infer<typeof ThirdPartyCompleteEmailSchema>

/** 前台第三方登录结果 */
export const ThirdPartyUserLoginResultSchema = z.object({
  token: z.string(),
  user: AuthUserSchema,
})
export type ThirdPartyUserLoginResultModel = z.infer<typeof ThirdPartyUserLoginResultSchema>

/** 后台第三方登录结果 */
export const ThirdPartyAdminLoginResultSchema = z.object({
  token: z.string(),
  admin: AdminSchema,
})
export type ThirdPartyAdminLoginResultModel = z.infer<typeof ThirdPartyAdminLoginResultSchema>

/** 补充邮箱后的前台登录结果（与普通第三方登录结果同形） */
export type ThirdPartyCompleteEmailResultModel = ThirdPartyUserLoginResultModel

/** 已登录用户发起绑定：指定平台 + 可选回跳路径，返回带 `intent=bind` 的授权地址 */
export const ThirdPartyBindAuthorizeSchema = z.object({
  key: ThirdPartyPlatformKeySchema,
  redirect: z.string().optional(),
})
export type ThirdPartyBindAuthorizeDto = z.infer<typeof ThirdPartyBindAuthorizeSchema>

export const ThirdPartyBindAuthorizeResultSchema = z.object({
  url: z.string(),
})
export type ThirdPartyBindAuthorizeResultModel = z.infer<typeof ThirdPartyBindAuthorizeResultSchema>

/** 已绑定平台列表 */
export const ThirdPartyBoundPlatformSchema = z.object({
  key: ThirdPartyPlatformKeySchema,
  name: z.string(),
  boundAt: z.union([z.string(), z.date()]).optional(),
})
export type ThirdPartyBoundPlatformModel = z.infer<typeof ThirdPartyBoundPlatformSchema>

export const ThirdPartyBindListSchema = z.object({
  items: z.array(ThirdPartyBoundPlatformSchema),
})
export type ThirdPartyBindListModel = z.infer<typeof ThirdPartyBindListSchema>

/** 解绑：按平台 key（幂等） */
export const ThirdPartyUnbindSchema = z.object({
  key: ThirdPartyPlatformKeySchema,
})
export type ThirdPartyUnbindDto = z.infer<typeof ThirdPartyUnbindSchema>
