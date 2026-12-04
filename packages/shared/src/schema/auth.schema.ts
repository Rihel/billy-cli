import { z } from 'zod'
import { BaseModelSchema } from './base.schema'
import { UserStatusSchema } from './user.schema'

export const AuthUserSchema = BaseModelSchema.extend({
  email: z.email(),
  realName: z.string().nullable().optional(),
  avatar: z.string().nullable().optional(),
  status: UserStatusSchema,
  /** 是否已设置密码（第三方建号没有密码，前端据此显示「设置密码」） */
  hasPassword: z.boolean(),
})
export type AuthUserModel = z.infer<typeof AuthUserSchema>

export const UpdateInfoSchema = z.object({
  realName: z.string().nullable().optional(),
  avatar: z.string().nullable().optional(),
})
export type UpdateInfoDto = z.infer<typeof UpdateInfoSchema>

export const RegisterSchema = z.object({
  email: z.email(),
  password: z.string().min(6),
  realName: z.string().optional(),
})
export type RegisterDto = z.infer<typeof RegisterSchema>
export const LoginSchema = z.object({
  email: z.email(),
  password: z.string(),
})
export type LoginDto = z.infer<typeof LoginSchema>

export const ForgotPasswordSchema = z.object({
  email: z.email(),
})
export type ForgotPasswordDto = z.infer<typeof ForgotPasswordSchema>

export const ResetPasswordSchema = z.object({
  token: z.string(),
  password: z.string().min(6),
})
export type ResetPasswordDto = z.infer<typeof ResetPasswordSchema>

export const ChangePasswordSchema = z.object({
  /** 无密码账号（第三方建号）首次设置密码时为空 */
  oldPassword: z.string().optional(),
  newPassword: z.string().min(6),
})
export type ChangePasswordDto = z.infer<typeof ChangePasswordSchema>

/** 登录/注册结果模型 */
export const AuthResultSchema = z.object({
  token: z.string(),
  user: AuthUserSchema,
})
export type AuthResultModel = z.infer<typeof AuthResultSchema>

/**
 * 通用成功响应模型。
 *
 * **刻意不带任何令牌字段**：找回密码的重置令牌只经邮件 / 可信渠道投递，
 * 绝不出现在 API 响应里（否则任何调用者都能重置任意邮箱的密码）。
 */
export const SuccessResultSchema = z.object({
  success: z.literal(true),
})
export type SuccessResultModel = z.infer<typeof SuccessResultSchema>
