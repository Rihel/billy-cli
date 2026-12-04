import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from '@repo/kits'
import { ThirdPartyPlatformStatus } from '@repo/shared'

/**
 * 第三方登录平台配置（内置 GitHub / Google / 飞书，迁移预置三行）。
 *
 * - `clientSecret` 存**信封密文**（AAD 绑定本行身份），不是明文；未配置为 `NULL`。
 * - 平台集合由代码与迁移决定，后台只改配置、不新增 / 删除，避免身份绑定悬空。
 */
@Entity('third_party_platforms')
@Index('uk_third_party_platform_key', ['key'], {
  unique: true,
  where: 'deleted_at IS NULL',
})
export class ThirdPartyPlatformEntity extends BaseEntity {
  /** 平台标识：`github` / `google` / `lark`（与适配器一致） */
  @Column({ name: 'key', type: 'varchar', length: 32 })
  key!: string

  /** 展示名 */
  @Column({ name: 'name', type: 'varchar', length: 64 })
  name!: string

  /** 适配器标识（当前与 key 相同；为将来一适配器多平台预留） */
  @Column({ name: 'provider', type: 'varchar', length: 32 })
  provider!: string

  @Column({ name: 'client_id', type: 'text', nullable: true })
  clientId: string | null = null

  /** 信封密文（`v1:keyId:iv:tag:ct`）；只写不读回，日志与响应里不出现 */
  @Column({ name: 'client_secret', type: 'text', nullable: true })
  clientSecret: string | null = null

  /** 是否对前台用户开放 */
  @Column({ name: 'supports_user', type: 'boolean', default: false })
  supportsUser = false

  /** 是否对后台管理员开放 */
  @Column({ name: 'supports_admin', type: 'boolean', default: false })
  supportsAdmin = false

  @Column({
    name: 'status',
    type: 'varchar',
    length: 20,
    default: ThirdPartyPlatformStatus.Disabled,
    comment: '平台启用状态',
  })
  status: string = ThirdPartyPlatformStatus.Disabled

  /** 登录页展示顺序（小的在前） */
  @Column({ name: 'sort', type: 'int', default: 0 })
  sort = 0
}
