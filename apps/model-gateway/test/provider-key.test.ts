import { describe, expect, it } from 'vitest'
import type { AiProviderKeyEntity } from '@repo/db'
import type { Db, RedisStore } from '@repo/kits'
import { ProviderKeyService } from '../src/keys/provider-key.service.js'

const key = (overrides: Record<string, unknown> = {}) =>
  ({
    id: 'k1',
    providerId: 'p1',
    label: '主账号',
    secret: 'sk-primary',
    status: 'active',
    weight: 10,
    rpm: null,
    tpm: null,
    dailyTokens: null,
    dailyCostMicros: null,
    lastUsedAt: null,
    failureCount: 0,
    ...overrides,
  }) as unknown as AiProviderKeyEntity

/** 只实现被测逻辑用到的那几个方法 */
const fakeDb = (rows: AiProviderKeyEntity[]): Db =>
  ({
    getRepository: () => ({ find: async () => rows }),
  }) as unknown as Db

const fakeRedis = (cooling: string[] = []): RedisStore =>
  ({
    get: async (name: string) => (cooling.some((item) => name.includes(item)) ? '1' : null),
  }) as unknown as RedisStore

const serviceOf = (rows: AiProviderKeyEntity[], cooling: string[] = []): ProviderKeyService =>
  new ProviderKeyService(fakeDb(rows), fakeRedis(cooling), {
    setContext: () => undefined,
    info: () => undefined,
    log: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  } as never)

describe('ProviderKeyService.peek（同步 / 探测用的 key 选择）', () => {
  it('池里有 key 时按权重取第一把，不用供应商上的那把', async () => {
    const service = serviceOf([key()])
    await expect(service.peek('p1', 'sk-provider')).resolves.toEqual({
      keyId: 'k1',
      secret: 'sk-primary',
    })
  })

  it('池里第一把在冷却中 → 跳过，取下一把', async () => {
    const service = serviceOf([key(), key({ id: 'k2', secret: 'sk-second', weight: 5 })], ['k1'])
    await expect(service.peek('p1', 'sk-provider')).resolves.toEqual({
      keyId: 'k2',
      secret: 'sk-second',
    })
  })

  it('池为空 → 回落到供应商上的那把（兼容旧配置）', async () => {
    const service = serviceOf([])
    await expect(service.peek('p1', 'sk-provider')).resolves.toEqual({
      keyId: null,
      secret: 'sk-provider',
    })
  })

  it('池空且没有供应商 key → 返回空 secret（调用方据此报"未配置密钥"）', async () => {
    const service = serviceOf([])
    await expect(service.peek('p1', null)).resolves.toEqual({ keyId: null, secret: null })
  })
})
