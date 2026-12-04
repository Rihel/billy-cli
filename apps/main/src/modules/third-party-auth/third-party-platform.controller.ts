import { Body, Controller, HttpCode, Inject, Post, UseGuards } from '@nestjs/common'
import { ThirdPartyPlatformUpdateSchema } from '@repo/shared'
import type { ThirdPartyPlatformUpdateDto } from '@repo/shared'
import { AdminAuthGuard } from '../admin/admin-auth.guard.js'
import { GodAdminGuard } from '../admin/god-admin.guard.js'
import { ThirdPartyAuthService } from './third-party-auth.service.js'

/**
 * 后台三方平台配置（/third-party/platform/*）。
 *
 * 只有超管能改：平台配置含 `clientSecret`，属于系统级凭据，
 * 普通管理员即使能进页面，接口也会被 `GodAdminGuard` 拒绝。
 */
@Controller('third-party/platform')
@UseGuards(AdminAuthGuard, GodAdminGuard)
export class ThirdPartyPlatformController {
  constructor(@Inject(ThirdPartyAuthService) private readonly service: ThirdPartyAuthService) {}

  @Post('list')
  @HttpCode(200)
  list() {
    return this.service.listPlatforms()
  }

  @Post('update')
  @HttpCode(200)
  update(@Body({ schema: ThirdPartyPlatformUpdateSchema }) input: ThirdPartyPlatformUpdateDto) {
    return this.service.updatePlatform(input)
  }
}
