import { pageWith, type PageQueryResult, Db } from '@repo/kits'
import { ThirdPartyIdentityEntity, ThirdPartyPlatformEntity, UserEntity } from '@repo/db'
import type { PageQueryUserDto, ThirdPartyBoundPlatformModel, UserModel } from '@repo/shared'
import { Brackets, In, type DeepPartial } from 'typeorm'
import { Inject, Injectable } from '@nestjs/common'

export type UserRecord = UserEntity

export const toUser = (
  record: UserEntity,
  thirdPartyBindings: ThirdPartyBoundPlatformModel[] = [],
): UserModel => {
  const {
    password: _password,
    resetPasswordToken: _resetPasswordToken,
    resetPasswordTokenExpiry: _resetPasswordTokenExpiry,
    deletedAt: _deletedAt,
    status,
    ...user
  } = record
  return {
    ...user,
    status: status as UserModel['status'],
    hasPassword: record.password !== null,
    thirdPartyBindings,
  }
}

@Injectable()
export class UserRepository {
  constructor(@Inject(Db) private readonly db: Db) {}

  private async repo() {
    return this.db.getRepository(UserEntity)
  }

  async findById(id: string): Promise<UserEntity | null> {
    const repo = await this.repo()
    return repo.findOneBy({ id })
  }

  /**
   * 批量查账号的第三方绑定（管理端列表 / 详情展示）。
   *
   * 一次查当前页所有 owner，避免逐行查询造成 N+1；平台只有几行，顺带全取后内存映射。
   */
  async findBindings(ownerIds: string[]): Promise<Map<string, ThirdPartyBoundPlatformModel[]>> {
    const result = new Map<string, ThirdPartyBoundPlatformModel[]>()
    if (ownerIds.length === 0) return result
    const [identities, platforms] = await Promise.all([
      this.db.getRepository(ThirdPartyIdentityEntity).find({
        where: { identityType: 'user', ownerId: In(ownerIds) },
        order: { createdAt: 'ASC' },
      }),
      this.db.getRepository(ThirdPartyPlatformEntity).find(),
    ])
    const platformMap = new Map(platforms.map((platform) => [platform.id, platform]))
    for (const identity of identities) {
      const platform = platformMap.get(identity.platformId)
      if (!platform) continue
      const list = result.get(identity.ownerId) ?? []
      list.push({
        key: platform.key as ThirdPartyBoundPlatformModel['key'],
        name: platform.name,
        boundAt: identity.createdAt,
      })
      result.set(identity.ownerId, list)
    }
    return result
  }

  /**
   * 事务内加行锁读取（并发解绑用）。
   *
   * 必须在 `@Transactional()` 事务中调用：`pessimistic_write` 依赖事务持锁，
   * 脱离事务会退化为普通 SELECT 或直接报错。
   */
  async findByIdForUpdate(id: string): Promise<UserEntity | null> {
    const repo = await this.repo()
    return repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } })
  }

  async findByEmail(email: string): Promise<UserEntity | null> {
    const repo = await this.repo()
    return repo.findOneBy({ email })
  }

  /**
   * 按重置令牌**哈希**查用户（库里只存 sha256，不存明文）。
   * 调用方负责先对用户带回的明文令牌做同样的哈希。
   */
  async findByResetTokenHash(tokenHash: string): Promise<UserEntity | null> {
    const repo = await this.repo()
    return repo.findOneBy({ resetPasswordToken: tokenHash })
  }

  async create(data: DeepPartial<UserEntity>): Promise<UserEntity> {
    const repo = await this.repo()
    return repo.save(repo.create(data))
  }

  async update(id: string, data: DeepPartial<UserEntity>): Promise<UserEntity | null> {
    const repo = await this.repo()
    const existing = await repo.findOneBy({ id })
    if (!existing) return null
    Object.assign(existing, data)
    return repo.save(existing)
  }

  async remove(id: string): Promise<UserEntity | null> {
    const repo = await this.repo()
    const existing = await repo.findOneBy({ id })
    if (!existing) return null
    await repo.remove(existing)
    return existing
  }

  async page(query: PageQueryUserDto): Promise<PageQueryResult<UserModel>> {
    const { page, size, keyword, status, orderBy = 'createdAt', order = 'desc' } = query
    const repo = await this.repo()
    const builder = repo.createQueryBuilder('u')
    if (keyword) {
      builder.andWhere(
        new Brackets((qb) => {
          qb.where('u.email ILIKE :keyword', {
            keyword: `%${keyword}%`,
          }).orWhere('u.realName ILIKE :keyword', { keyword: `%${keyword}%` })
        }),
      )
    }
    if (status) {
      builder.andWhere('u.status = :status', { status })
    }
    builder.orderBy(`u.${orderBy}`, order === 'asc' ? 'ASC' : 'DESC')
    const { data, total } = await pageWith(builder, page, size)
    const bindings = await this.findBindings(data.map((item) => item.id))
    return {
      items: data.map((item) => toUser(item, bindings.get(item.id) ?? [])),
      total,
      page,
      size,
    }
  }
}
