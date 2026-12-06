import { describe, expect, it, vi } from 'vitest'
import { ThirdPartyLastLoginMethodError } from '../src/modules/third-party-auth/errors.js'
import { ThirdPartyUnbindService } from '../src/modules/third-party-auth/third-party-unbind.service.js'

/**
 * 解绑的数据库一致性边界（issue #6）。
 *
 * 外层 Redis 锁只做争用控制；「至少保留一种登录方式」由事务 + owner 行锁保证。
 * 这里直接测事务内的核心逻辑 `unbindLocked`（不触发 @Transactional 需要的真实数据源）。
 */
const createService = () => {
  const platforms = { findByKey: vi.fn() }
  const identities = { findByOwner: vi.fn(), listByOwner: vi.fn(), remove: vi.fn() }
  const users = { findByIdForUpdate: vi.fn(), findById: vi.fn() }
  const admins = { findByIdForUpdate: vi.fn(), findById: vi.fn() }
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() }

  const service = new ThirdPartyUnbindService(
    platforms as never,
    identities as never,
    users as never,
    admins as never,
    logger as never,
  )

  return { service, platforms, identities, users, admins, logger }
}

describe('解绑时的「至少保留一种登录方式」（issue #6）', () => {
  it('仅剩一个绑定且账号没有密码时拒绝解绑', async () => {
    const { service, platforms, identities, users } = createService()
    platforms.findByKey.mockResolvedValue({ id: 'p1', key: 'github' })
    identities.findByOwner.mockResolvedValue({ id: 'i1', platformId: 'p1' })
    identities.listByOwner.mockResolvedValue([{ id: 'i1' }])
    users.findByIdForUpdate.mockResolvedValue({ id: 'u1', password: null })
    users.findById.mockResolvedValue({ id: 'u1', password: null })

    await expect(service.unbindLocked('user', 'u1', 'github')).rejects.toBeInstanceOf(
      ThirdPartyLastLoginMethodError,
    )
    expect(identities.remove).not.toHaveBeenCalled()
  })

  it('账号还有另一个第三方绑定时允许解绑', async () => {
    const { service, platforms, identities, users } = createService()
    platforms.findByKey.mockResolvedValue({ id: 'p1', key: 'github' })
    identities.findByOwner.mockResolvedValue({ id: 'i1', platformId: 'p1' })
    identities.listByOwner.mockResolvedValue([{ id: 'i1' }, { id: 'i2' }])
    users.findByIdForUpdate.mockResolvedValue({ id: 'u1', password: null })
    users.findById.mockResolvedValue({ id: 'u1', password: null })

    await expect(service.unbindLocked('user', 'u1', 'github')).resolves.toEqual({ success: true })
    expect(identities.remove).toHaveBeenCalledWith('i1')
  })

  it('账号有密码时允许解绑最后一个第三方绑定', async () => {
    const { service, platforms, identities, users } = createService()
    platforms.findByKey.mockResolvedValue({ id: 'p1', key: 'github' })
    identities.findByOwner.mockResolvedValue({ id: 'i1', platformId: 'p1' })
    identities.listByOwner.mockResolvedValue([{ id: 'i1' }])
    users.findByIdForUpdate.mockResolvedValue({ id: 'u1', password: 'hash' })
    users.findById.mockResolvedValue({ id: 'u1', password: 'hash' })

    await expect(service.unbindLocked('user', 'u1', 'github')).resolves.toEqual({ success: true })
    expect(identities.remove).toHaveBeenCalledWith('i1')
  })

  it('解绑前先锁 owner 行（并发解绑在数据库层串行）', async () => {
    const { service, platforms, identities, users } = createService()
    platforms.findByKey.mockResolvedValue({ id: 'p1', key: 'github' })
    identities.findByOwner.mockResolvedValue({ id: 'i1', platformId: 'p1' })
    identities.listByOwner.mockResolvedValue([{ id: 'i1' }])
    users.findByIdForUpdate.mockResolvedValue({ id: 'u1', password: 'hash' })
    users.findById.mockResolvedValue({ id: 'u1', password: 'hash' })

    await service.unbindLocked('user', 'u1', 'github')
    expect(users.findByIdForUpdate).toHaveBeenCalledWith('u1')
  })
})
