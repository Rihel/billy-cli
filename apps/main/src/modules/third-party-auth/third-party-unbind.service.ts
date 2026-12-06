import { AppLogger, Transactional } from '@repo/kits'
import { type SuccessResultModel, type ThirdPartyIdentityTypeValue } from '@repo/shared'
import { Inject, Injectable } from '@nestjs/common'
import { AdminRepository } from '../admin/admin.repository.js'
import { AdminNotFoundError } from '../admin/errors.js'
import { UserNotFoundError } from '../user/errors.js'
import { UserRepository } from '../user/user.repository.js'
import { ThirdPartyLastLoginMethodError, ThirdPartyPlatformNotFoundError } from './errors.js'
import { ThirdPartyIdentityRepository } from './third-party-identity.repository.js'
import { ThirdPartyPlatformRepository } from './third-party-platform.repository.js'

/**
 * 解绑的数据库一致性边界。
 *
 * 外层 `ThirdPartyAuthService.unbind` 用 `RedisLockService.withLock`（带看门狗续期）
 * 做争用控制；真正的**正确性边界**在这里：数据库事务 + 锁住 owner 行，
 * 让并发的「读绑定列表 → 校验至少保留一种登录方式 → 删除」串行执行。
 *
 * 只靠固定租约的 Redis 锁是不够的：临界区慢于租约时锁会过期，
 * 两个请求都可能基于过期状态通过检查（issue #6）。
 */
@Injectable()
export class ThirdPartyUnbindService {
  constructor(
    @Inject(ThirdPartyPlatformRepository)
    private readonly platforms: ThirdPartyPlatformRepository,
    @Inject(ThirdPartyIdentityRepository)
    private readonly identities: ThirdPartyIdentityRepository,
    @Inject(UserRepository) private readonly users: UserRepository,
    @Inject(AdminRepository) private readonly admins: AdminRepository,
    @Inject(AppLogger) private readonly logger: AppLogger,
  ) {}

  /** 解绑：事务内锁 owner 行后执行（供 controller 链路调用） */
  @Transactional()
  async unbind(
    identityType: ThirdPartyIdentityTypeValue,
    ownerId: string,
    key: string,
  ): Promise<SuccessResultModel> {
    return this.unbindLocked(identityType, ownerId, key)
  }

  /**
   * 事务内核心逻辑。
   *
   * 独立成 public 方法是为了单测能直接覆盖「至少保留一种登录方式」的判断
   * （不触发 `@Transactional()` 需要的真实数据源）。
   */
  async unbindLocked(
    identityType: ThirdPartyIdentityTypeValue,
    ownerId: string,
    key: string,
  ): Promise<SuccessResultModel> {
    // 先锁 owner 行：并发的两次解绑在数据库层串行，后到的请求会等前者提交后再读绑定列表
    if (identityType === 'user') {
      const user = await this.users.findByIdForUpdate(ownerId)
      if (!user) throw new UserNotFoundError(ownerId)
    } else {
      const admin = await this.admins.findByIdForUpdate(ownerId)
      if (!admin) throw new AdminNotFoundError(ownerId)
    }

    const platform = await this.platforms.findByKey(key)
    if (!platform) throw new ThirdPartyPlatformNotFoundError(key)
    const identity = await this.identities.findByOwner(platform.id, identityType, ownerId)
    if (!identity) {
      this.logger.log('第三方登录：未找到绑定，跳过解绑', { key, identityType, ownerId })
      return { success: true }
    }

    const remaining = (await this.identities.listByOwner(identityType, ownerId)).filter(
      (row) => row.id !== identity.id,
    )
    await this.assertLoginMethodRemains(identityType, ownerId, remaining.length)
    await this.identities.remove(identity.id)
    this.logger.log('第三方登录：解绑成功', {
      key,
      identityType,
      ownerId,
      remainingBindings: remaining.length,
    })
    return { success: true }
  }

  /** 解绑前校验：至少保留一种登录方式（密码或其他第三方绑定） */
  private async assertLoginMethodRemains(
    identityType: ThirdPartyIdentityTypeValue,
    ownerId: string,
    remainingBindings: number,
  ): Promise<void> {
    if (identityType === 'user') {
      const user = await this.users.findById(ownerId)
      if (user?.password) return
      if (remainingBindings > 0) return
      throw new ThirdPartyLastLoginMethodError()
    }
    const admin = await this.admins.findById(ownerId)
    if (admin?.password) return
    if (remainingBindings > 0) return
    throw new ThirdPartyLastLoginMethodError()
  }
}
