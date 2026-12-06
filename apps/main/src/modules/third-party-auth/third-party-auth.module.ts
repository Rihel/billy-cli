import { Module } from '@nestjs/common'
import { AdminModule } from '../admin/admin.module.js'
import { AuthModule } from '../auth/auth.module.js'
import { UserModule } from '../user/user.module.js'
import { AdminThirdPartyController } from './admin-third-party.controller.js'
import { ThirdPartyAdminBindController } from './third-party-admin-bind.controller.js'
import { ThirdPartyAuthService } from './third-party-auth.service.js'
import { ThirdPartyIdentityRepository } from './third-party-identity.repository.js'
import { ThirdPartyPlatformController } from './third-party-platform.controller.js'
import { ThirdPartyPlatformRepository } from './third-party-platform.repository.js'
import { ThirdPartyUnbindService } from './third-party-unbind.service.js'
import { UserThirdPartyController } from './user-third-party.controller.js'

/**
 * 第三方授权登录模块（设计 `docs/design/third-party-auth.md`）。
 *
 * 职责：
 * - 平台配置（后台超管维护，secret 信封加密）；
 * - OAuth 授权 / 回调 / 一次性票据换登录态（前台与后台各一套入口）；
 * - 账号绑定 / 解绑（个人中心）。
 *
 * 登录签发复用 `AuthService` / `AdminService` 的 `issueSession`，不另起认证体系。
 */
@Module({
  imports: [AdminModule, AuthModule, UserModule],
  controllers: [
    UserThirdPartyController,
    AdminThirdPartyController,
    ThirdPartyPlatformController,
    ThirdPartyAdminBindController,
  ],
  providers: [
    ThirdPartyPlatformRepository,
    ThirdPartyIdentityRepository,
    ThirdPartyAuthService,
    ThirdPartyUnbindService,
  ],
  exports: [ThirdPartyAuthService],
})
export class ThirdPartyAuthModule {}
