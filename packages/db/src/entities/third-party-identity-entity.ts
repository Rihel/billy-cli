import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from '@repo/kits'

/**
 * 第三方身份绑定：平台身份（`subject`）↔ 本系统账号（`users` / `admins`）。
 *
 * 两条唯一约束（软删行不参与）：
 * - `(platform_id, identity_type, subject)`：同一侧内，一个第三方身份只能绑一个账号；
 * - `(platform_id, identity_type, owner_id)`：一个账号在同一平台只能绑一个第三方身份。
 *
 * **不跨侧限制**：同一个 `subject` 可以同时存在一条 `user` 绑定和一条 `admin` 绑定，
 * 前台与后台是两套隔离体系，各自授权、各自解绑、互不影响。
 *
 * 不建外键，按仓库惯例用逻辑关联 + 索引。
 */
@Entity('third_party_identities')
@Index('uk_third_party_identity', ['platformId', 'identityType', 'subject'], {
  unique: true,
  where: 'deleted_at IS NULL',
})
@Index('uk_third_party_owner', ['platformId', 'identityType', 'ownerId'], {
  unique: true,
  where: 'deleted_at IS NULL',
})
export class ThirdPartyIdentityEntity extends BaseEntity {
  @Column({ name: 'platform_id', type: 'varchar', length: 20 })
  platformId!: string

  /** `user` / `admin` */
  @Column({ name: 'identity_type', type: 'varchar', length: 10 })
  identityType!: string

  /** `users.id` 或 `admins.id`，按 identityType 解释 */
  @Column({ name: 'owner_id', type: 'varchar', length: 20 })
  ownerId!: string

  /** 平台侧唯一标识：GitHub `id` / Google `sub` / 飞书 `open_id` */
  @Column({ name: 'subject', type: 'varchar', length: 191 })
  subject!: string

  /** 绑定时的邮箱快照（排障用，不作为权威数据） */
  @Column({ name: 'email', type: 'text', nullable: true })
  email: string | null = null

  @Column({ name: 'nickname', type: 'text', nullable: true })
  nickname: string | null = null

  @Column({ name: 'avatar', type: 'text', nullable: true })
  avatar: string | null = null
}
