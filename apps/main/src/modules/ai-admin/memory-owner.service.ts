import { Inject, Injectable } from '@nestjs/common'
import { AdminEntity, UserEntity } from '@repo/db'
import { Db } from '@repo/kits'
import { In } from 'typeorm'

/**
 * 记忆归属的**展示名**解析。
 *
 * 记忆表的 `user_id` 是逻辑引用（无外键），值可能是管理员 id，也可能是前台用户 id
 * （会话归属同样有这两种身份）。20 位随机串铺在后台列表里读不出人，
 * 所以列表接口按 id 批量回表取显示名（`realName` 优先，退回 `email`）。
 *
 * 只做展示：查不到就返回空，前端显示「未知用户」，不影响治理操作。
 */
@Injectable()
export class MemoryOwnerService {
  constructor(@Inject(Db) private readonly db: Db) {}

  async resolveNames(ids: readonly string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter(Boolean))]
    if (unique.length === 0) return new Map()

    const [admins, users] = await Promise.all([
      this.db.getRepository(AdminEntity).find({
        where: { id: In(unique) },
        select: { id: true, realName: true, email: true },
      }),
      this.db.getRepository(UserEntity).find({
        where: { id: In(unique) },
        select: { id: true, realName: true, email: true },
      }),
    ])

    const names = new Map<string, string>()
    for (const row of [...admins, ...users]) {
      const name = row.realName?.trim() || row.email
      if (name) names.set(row.id, name)
    }
    return names
  }
}
