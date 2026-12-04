import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ThirdPartyAuthService } from '../src/modules/third-party-auth/third-party-auth.service.js'
import {
  ThirdPartyAlreadyBoundError,
  ThirdPartyOperationBusyError,
  ThirdPartyTicketInvalidError,
} from '../src/modules/third-party-auth/errors.js'

/**
 * 第三方登录的并发 / 一次性边界（issue #4）。
 *
 * 全部用 mock 构造服务，不需要 DB / Redis：
 * - 身份创建遇到唯一索引冲突时必须校验归属，不能把「别人的绑定」当成功；
 * - 登录票据与补邮箱票据必须原子消费，只能兑换一次；
 * - 解绑必须串行化，拿不到锁时明确报忙而不是继续删绑定。
 */

const profile = {
  subject: 'subject-1',
  email: 'user@example.com',
  emailVerified: true,
  name: 'User',
  avatar: null,
}

const createService = () => {
  const platforms = {
    findAll: vi.fn(),
    findByKey: vi.fn(),
    findById: vi.fn(),
    update: vi.fn(),
  }
  const identities = {
    findBySubject: vi.fn(),
    findByOwner: vi.fn(),
    listByOwner: vi.fn(),
    create: vi.fn(),
    remove: vi.fn(),
  }
  const users = {
    findByEmail: vi.fn(),
    findById: vi.fn(),
    create: vi.fn(),
    remove: vi.fn(),
  }
  const admins = { findById: vi.fn() }
  const authService = { issueSession: vi.fn(), getMe: vi.fn() }
  const adminService = { issueSession: vi.fn(), getMe: vi.fn() }
  const redis = {
    getJson: vi.fn(),
    getDelJson: vi.fn(),
    setJson: vi.fn(),
    del: vi.fn(),
    acquireLock: vi.fn(),
    releaseLock: vi.fn(),
  }
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const config = {
    getOrThrow: () => ({
      appUrl: 'http://web.local',
      adminUrl: 'http://admin.local',
      thirdPartyRedirectBaseUrl: 'http://main.local',
    }),
    get: () => ({ keys: {}, current: 'v1' }),
  }

  const service = new ThirdPartyAuthService(
    platforms as never,
    identities as never,
    users as never,
    admins as never,
    authService as never,
    adminService as never,
    redis as never,
    logger as never,
    config as never,
  )

  return { service, platforms, identities, users, admins, authService, adminService, redis, logger }
}

describe('身份创建的唯一索引冲突（issue #4-1）', () => {
  it('记录属于其他 owner 时抛「已被绑定」，不静默当成功', async () => {
    const { service, identities } = createService()
    identities.create.mockRejectedValue(new Error('duplicate key'))
    identities.findBySubject.mockResolvedValue({ ownerId: 'other-owner' })

    await expect(
      (
        service as unknown as { createIdentity: (...args: unknown[]) => Promise<void> }
      ).createIdentity({ id: 'p1', key: 'github' }, 'user', 'me', profile),
    ).rejects.toBeInstanceOf(ThirdPartyAlreadyBoundError)
  })

  it('记录属于当前 owner 时按幂等成功', async () => {
    const { service, identities } = createService()
    identities.create.mockRejectedValue(new Error('duplicate key'))
    identities.findBySubject.mockResolvedValue({ ownerId: 'me' })

    await expect(
      (
        service as unknown as { createIdentity: (...args: unknown[]) => Promise<void> }
      ).createIdentity({ id: 'p1', key: 'github' }, 'user', 'me', profile),
    ).resolves.toBeUndefined()
  })
})

describe('登录票据只能兑换一次（issue #4-2）', () => {
  it('第二次兑换同一张票时报「票据无效」', async () => {
    const { service, redis, authService } = createService()
    redis.getDelJson
      .mockResolvedValueOnce({ token: 'token-1', identityType: 'user', ownerId: 'u1' })
      .mockResolvedValueOnce(null)
    authService.getMe.mockResolvedValue({ id: 'u1', email: 'user@example.com' })

    await expect(service.exchange({ ticket: 't1', identityType: 'user' })).resolves.toEqual({
      token: 'token-1',
      user: { id: 'u1', email: 'user@example.com' },
    })
    await expect(service.exchange({ ticket: 't1', identityType: 'user' })).rejects.toBeInstanceOf(
      ThirdPartyTicketInvalidError,
    )
  })
})

describe('补邮箱票据的原子消费与补偿（issue #4-3）', () => {
  const emailTicket = {
    platformId: 'p1',
    platformKey: 'lark',
    subject: 'subject-1',
    name: '李海',
    avatar: null,
    redirect: '/',
  }

  it('票据第二次提交时直接报「票据无效」，且不建号', async () => {
    const { service, redis, users } = createService()
    redis.getDelJson.mockResolvedValueOnce(null)

    await expect(
      service.completeEmail({ ticket: 'e1', email: 'new@example.com' }),
    ).rejects.toBeInstanceOf(ThirdPartyTicketInvalidError)
    expect(users.create).not.toHaveBeenCalled()
  })

  it('第三方身份已被绑定时不建号', async () => {
    const { service, redis, users, identities } = createService()
    redis.getDelJson.mockResolvedValueOnce(emailTicket)
    users.findByEmail.mockResolvedValue(null)
    identities.findBySubject.mockResolvedValue({ ownerId: 'other-owner' })

    await expect(
      service.completeEmail({ ticket: 'e1', email: 'new@example.com' }),
    ).rejects.toBeInstanceOf(ThirdPartyAlreadyBoundError)
    expect(users.create).not.toHaveBeenCalled()
  })

  it('身份绑定失败时回滚刚建的用户，避免孤立账号', async () => {
    const { service, redis, users, identities } = createService()
    redis.getDelJson.mockResolvedValueOnce(emailTicket)
    users.findByEmail.mockResolvedValue(null)
    identities.findBySubject.mockResolvedValue(null)
    users.create.mockResolvedValue({ id: 'u-new' })
    users.remove.mockResolvedValue(null)
    identities.create.mockRejectedValue(new Error('duplicate key'))

    await expect(service.completeEmail({ ticket: 'e1', email: 'new@example.com' })).rejects.toThrow(
      'duplicate key',
    )
    expect(users.remove).toHaveBeenCalledWith('u-new')
  })
})

describe('解绑串行化（issue #4-4）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('拿不到解绑锁时明确报忙，不删绑定', async () => {
    const { service, redis, identities } = createService()
    redis.acquireLock.mockResolvedValue(null)

    await expect(service.unbind('user', 'u1', 'github')).rejects.toBeInstanceOf(
      ThirdPartyOperationBusyError,
    )
    expect(identities.remove).not.toHaveBeenCalled()
  })

  it('拿到锁后执行解绑并释放锁', async () => {
    const { service, platforms, identities, users, redis } = createService()
    platforms.findByKey.mockResolvedValue({ id: 'p1', key: 'github' })
    identities.findByOwner.mockResolvedValue({ id: 'i1', platformId: 'p1' })
    identities.listByOwner.mockResolvedValue([{ id: 'i1' }])
    users.findById.mockResolvedValue({ id: 'u1', password: 'hash' })
    redis.acquireLock.mockResolvedValue('lock-token')
    redis.releaseLock.mockResolvedValue(true)

    await expect(service.unbind('user', 'u1', 'github')).resolves.toEqual({ success: true })
    expect(identities.remove).toHaveBeenCalledWith('i1')
    expect(redis.releaseLock).toHaveBeenCalledWith('third-party:unbind:user:u1', 'lock-token')
  })
})
