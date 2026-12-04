import { Body, Controller, HttpCode, Inject, Post, UseGuards } from '@nestjs/common'
import { ThirdPartyBindAuthorizeSchema, ThirdPartyUnbindSchema } from '@repo/shared'
import type { ThirdPartyBindAuthorizeDto, ThirdPartyUnbindDto } from '@repo/shared'
import { currentAdminId } from '../../common/security/index.js'
import { AdminAuthGuard } from '../admin/admin-auth.guard.js'
import { ThirdPartyAuthService } from './third-party-auth.service.js'

/**
 * 管理员个人中心：绑定 / 解绑第三方账号（/third-party/admin/bind/*）。
 *
 * 管理员第三方登录的前置步骤 —— 未绑定直接走第三方登录会被 1018 拒绝。
 */
@Controller('third-party/admin/bind')
@UseGuards(AdminAuthGuard)
export class ThirdPartyAdminBindController {
  constructor(@Inject(ThirdPartyAuthService) private readonly service: ThirdPartyAuthService) {}

  @Post('authorize')
  @HttpCode(200)
  bindAuthorize(
    @Body({ schema: ThirdPartyBindAuthorizeSchema }) input: ThirdPartyBindAuthorizeDto,
  ) {
    return this.service.createBindAuthorize({
      key: input.key,
      identityType: 'admin',
      ownerId: currentAdminId(),
      redirect: input.redirect,
    })
  }

  @Post('list')
  @HttpCode(200)
  bindList() {
    return this.service.listBindings('admin', currentAdminId())
  }

  @Post('remove')
  @HttpCode(200)
  bindRemove(@Body({ schema: ThirdPartyUnbindSchema }) input: ThirdPartyUnbindDto) {
    return this.service.unbind('admin', currentAdminId(), input.key)
  }
}
