import { Db } from '@repo/kits'
import { ThirdPartyPlatformEntity } from '@repo/db'
import { Inject, Injectable } from '@nestjs/common'
import type { DeepPartial } from 'typeorm'

@Injectable()
export class ThirdPartyPlatformRepository {
  constructor(@Inject(Db) private readonly db: Db) {}

  private async repo() {
    return this.db.getRepository(ThirdPartyPlatformEntity)
  }

  /** 全部平台（含停用），按展示顺序 */
  async findAll(): Promise<ThirdPartyPlatformEntity[]> {
    return (await this.repo()).find({ order: { sort: 'ASC', createdAt: 'ASC' } })
  }

  async findByKey(key: string): Promise<ThirdPartyPlatformEntity | null> {
    return (await this.repo()).findOneBy({ key })
  }

  async findById(id: string): Promise<ThirdPartyPlatformEntity | null> {
    return (await this.repo()).findOneBy({ id })
  }

  async update(
    id: string,
    data: DeepPartial<ThirdPartyPlatformEntity>,
  ): Promise<ThirdPartyPlatformEntity | null> {
    const repo = await this.repo()
    const existing = await repo.findOneBy({ id })
    if (!existing) return null
    Object.assign(existing, data)
    return repo.save(existing)
  }
}
