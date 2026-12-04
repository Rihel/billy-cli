import type { ThirdPartyAdapter } from '../types.js'
import { githubAdapter } from './github.js'
import { googleAdapter } from './google.js'
import { larkAdapter } from './lark.js'

/** 内置平台适配器表（key 与 `third_party_platforms.key` 一致） */
export const THIRD_PARTY_ADAPTERS = {
  github: githubAdapter,
  google: googleAdapter,
  lark: larkAdapter,
} as const

export type ThirdPartyAdapterKey = keyof typeof THIRD_PARTY_ADAPTERS

export const getThirdPartyAdapter = (key: string): ThirdPartyAdapter | null =>
  (THIRD_PARTY_ADAPTERS as Record<string, ThirdPartyAdapter | undefined>)[key] ?? null
