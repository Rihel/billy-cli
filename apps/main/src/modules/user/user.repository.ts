import { pageWith, type PageQueryResult, Db } from '@repo/kits'
import { UserEntity } from '@repo/db'
import type { PageQueryUserDto, UserModel } from '@repo/shared'
import { Brackets, type DeepPartial } from 'typeorm'
import { Inject, Injectable } from '@nestjs/common'

export type UserRecord = UserEntity

export const toUser = (record: UserEntity): UserModel => {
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
    return { items: data.map(toUser), total, page, size }
  }
}
