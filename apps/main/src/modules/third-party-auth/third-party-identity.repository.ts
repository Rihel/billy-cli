import { Db } from '@repo/kits'
import { ThirdPartyIdentityEntity } from '@repo/db'
import { Inject, Injectable } from '@nestjs/common'
import type { DeepPartial } from 'typeorm'

@Injectable()
export class ThirdPartyIdentityRepository {
  constructor(@Inject(Db) private readonly db: Db) {}

  private async repo() {
    return this.db.getRepository(ThirdPartyIdentityEntity)
  }

  async findBySubject(
    platformId: string,
    identityType: string,
    subject: string,
  ): Promise<ThirdPartyIdentityEntity | null> {
    return (await this.repo()).findOneBy({ platformId, identityType, subject })
  }

  async findByOwner(
    platformId: string,
    identityType: string,
    ownerId: string,
  ): Promise<ThirdPartyIdentityEntity | null> {
    return (await this.repo()).findOneBy({ platformId, identityType, ownerId })
  }

  /** 某个账号绑定过的全部平台身份 */
  async listByOwner(identityType: string, ownerId: string): Promise<ThirdPartyIdentityEntity[]> {
    return (await this.repo()).find({
      where: { identityType, ownerId },
      order: { createdAt: 'ASC' },
    })
  }

  async create(data: DeepPartial<ThirdPartyIdentityEntity>): Promise<ThirdPartyIdentityEntity> {
    const repo = await this.repo()
    return repo.save(repo.create(data))
  }

  /** 解绑：软删（唯一索引只约束未删除行，解绑后可重新绑定） */
  async remove(id: string): Promise<void> {
    await (await this.repo()).softDelete({ id })
  }
}
