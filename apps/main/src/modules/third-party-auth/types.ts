import type * as client from 'openid-client'
import type { ThirdPartyIdentityTypeValue, ThirdPartyPlatformKeyValue } from '@repo/shared'

/** 各平台 userinfo 归一化后的统一结构 */
export interface ThirdPartyProfile {
  /** 平台侧唯一标识：GitHub `id` / Google `sub` / 飞书 `open_id` */
  subject: string
  email: string | null
  emailVerified: boolean
  name: string | null
  avatar: string | null
}

/**
 * 平台适配器：授权 URL 构造与 token 交换统一交给 `openid-client`，
 * 各平台只负责「端点 + scope + userinfo 字段归一化」。
 */
export interface ThirdPartyAdapter {
  key: ThirdPartyPlatformKeyValue
  name: string
  scopes: string[]
  /** GitHub OAuth App 不支持 PKCE；Google / 飞书支持 */
  supportsPkce: boolean
  createConfiguration(input: { clientId: string; clientSecret: string }): client.Configuration
  fetchProfile(input: { accessToken: string }): Promise<ThirdPartyProfile>
}

export type ThirdPartyIntent = 'login' | 'bind'

/** Redis 里的一次性授权状态（10 分钟） */
export interface StoredThirdPartyState {
  platformKey: string
  identityType: ThirdPartyIdentityTypeValue
  intent: ThirdPartyIntent
  /** 绑定发起时的当前身份 id；登录态为空 */
  ownerId?: string
  /** 登录 / 绑定完成后前端回跳的站内路径 */
  redirect: string
  codeVerifier: string
  createdAt: number
}

/** Redis 里的一次性登录票据（60 秒）；token 只在服务端短暂停留 */
export interface StoredThirdPartyTicket {
  token: string
  identityType: ThirdPartyIdentityTypeValue
  ownerId: string
}

/**
 * 第三方账号没有邮箱时，回调先落这里（10 分钟），等用户补完邮箱再建号。
 * 只存建号必需的信息，不含 token。
 */
export interface StoredThirdPartyEmailTicket {
  platformId: string
  platformKey: string
  subject: string
  name: string | null
  avatar: string | null
  redirect: string
}
