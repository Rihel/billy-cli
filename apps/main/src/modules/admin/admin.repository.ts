import { pageWith, type PageQueryResult, Db } from '@repo/kits'
import { AdminEntity, ThirdPartyIdentityEntity, ThirdPartyPlatformEntity } from '@repo/db'
import type { AdminModel, PageQueryAdminDto, ThirdPartyBoundPlatformModel } from '@repo/shared'
import { Brackets, In, type DeepPartial } from 'typeorm'
import { Inject, Injectable } from '@nestjs/common'

export type AdminRecord = AdminEntity

/** 数据库记录 → 对外模型：剔除敏感字段，并将 status 收敛为枚举字面量 */
export const toAdmin = (
  record: AdminEntity,
  thirdPartyBindings: ThirdPartyBoundPlatformModel[] = [],
): AdminModel => {
  const { password: _password, deletedAt: _deletedAt, status, ...admin } = record
  return {
    ...admin,
    status: status as AdminModel['status'],
    thirdPartyBindings,
  }
}

@Injectable()
export class AdminRepository {
  constructor(@Inject(Db) private readonly db: Db) {}

  private async repo() {
    return this.db.getRepository(AdminEntity)
  }

  async findById(id: string): Promise<AdminEntity | null> {
    const repo = await this.repo()
    return repo.findOneBy({ id })
  }

  /** 批量查管理员的第三方绑定（列表 / 详情展示，避免 N+1） */
  async findBindings(ownerIds: string[]): Promise<Map<string, ThirdPartyBoundPlatformModel[]>> {
    const result = new Map<string, ThirdPartyBoundPlatformModel[]>()
    if (ownerIds.length === 0) return result
    const [identities, platforms] = await Promise.all([
      this.db.getRepository(ThirdPartyIdentityEntity).find({
        where: { identityType: 'admin', ownerId: In(ownerIds) },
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
  async findByIdForUpdate(id: string): Promise<AdminEntity | null> {
    const repo = await this.repo()
    return repo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } })
  }

  async findByEmail(email: string): Promise<AdminEntity | null> {
    const repo = await this.repo()
    return repo.findOneBy({ email })
  }

  /** 按类型计数（软删不计）；最后一个超管的判定与种子服务都用它 */
  async countByType(type: string): Promise<number> {
    const repo = await this.repo()
    return repo.count({ where: { type } })
  }

  /** 按类型计数，**含软删**：区分「从来没建过超管」与「超管被删了」（后者不自动重建） */
  async countByTypeIncludingDeleted(type: string): Promise<number> {
    const repo = await this.repo()
    return repo.count({ where: { type }, withDeleted: true })
  }

  async create(data: DeepPartial<AdminEntity>): Promise<AdminEntity> {
    const repo = await this.repo()
    return repo.save(repo.create(data))
  }

  async update(id: string, data: DeepPartial<AdminEntity>): Promise<AdminEntity | null> {
    const repo = await this.repo()
    const existing = await repo.findOneBy({ id })
    if (!existing) return null
    Object.assign(existing, data)
    return repo.save(existing)
  }

  async remove(id: string): Promise<AdminEntity | null> {
    const repo = await this.repo()
    const existing = await repo.findOneBy({ id })
    if (!existing) return null
    await repo.remove(existing)
    return existing
  }

  async page(query: PageQueryAdminDto): Promise<PageQueryResult<AdminModel>> {
    const { page, size, keyword, status, orderBy = 'createdAt', order = 'desc' } = query
    const repo = await this.repo()
    const builder = repo.createQueryBuilder('a')
    if (keyword) {
      builder.andWhere(
        new Brackets((qb) => {
          qb.where('a.email ILIKE :keyword', {
            keyword: `%${keyword}%`,
          }).orWhere('a.realName ILIKE :keyword', { keyword: `%${keyword}%` })
        }),
      )
    }
    if (status) {
      builder.andWhere('a.status = :status', { status })
    }
    builder.orderBy(`a.${orderBy}`, order === 'asc' ? 'ASC' : 'DESC')
    const { data, total } = await pageWith(builder, page, size)
    const bindings = await this.findBindings(data.map((item) => item.id))
    return {
      items: data.map((item) => toAdmin(item, bindings.get(item.id) ?? [])),
      total,
      page,
      size,
    }
  }
}
