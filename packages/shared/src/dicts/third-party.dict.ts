import { createDict } from '../utils'

/**
 * 内置第三方登录平台。
 *
 * 平台集合由代码与迁移决定（纯内置适配器），不开放后台自由新增；
 * 加平台 = 加适配器 + 补迁移，属于已接受的取舍。
 */
export const ThirdPartyPlatformKey = createDict({
  Github: { label: 'GitHub', value: 'github' },
  Google: { label: 'Google', value: 'google' },
  Lark: { label: '飞书', value: 'lark' },
})

export type ThirdPartyPlatformKeyValue = 'github' | 'google' | 'lark'

/** 全部平台，顺序即后台默认排序 */
export const THIRD_PARTY_PLATFORM_KEYS: readonly ThirdPartyPlatformKeyValue[] = [
  'github',
  'google',
  'lark',
]

/** 平台启用状态 */
export const ThirdPartyPlatformStatus = createDict({
  Enabled: { label: '已启用', value: 'enabled' },
  Disabled: { label: '已停用', value: 'disabled' },
})

export type ThirdPartyPlatformStatusValue = 'enabled' | 'disabled'

/**
 * 第三方身份归属的类型。
 *
 * 与登录体系一致：`user` 绑 `users`，`admin` 绑 `admins`。
 * 同一个平台身份（同一 `subject`）可以分别绑一个前台用户和一个后台管理员，两条记录互不影响。
 */
export const ThirdPartyIdentityType = createDict({
  User: { label: '前台用户', value: 'user' },
  Admin: { label: '后台管理员', value: 'admin' },
})

export type ThirdPartyIdentityTypeValue = 'user' | 'admin'
