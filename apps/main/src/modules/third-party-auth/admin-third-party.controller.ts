import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common'
import type { Response } from 'express'
import { ThirdPartyExchangeSchema } from '@repo/shared'
import type { ThirdPartyExchangeDto } from '@repo/shared'
import { RateLimit, RateLimitGuard } from '../../common/security/index.js'
import { ThirdPartyAuthService } from './third-party-auth.service.js'

/**
 * 后台管理员第三方登录（/admin/third-party/*）。
 *
 * 与前台对称，但**不自动建号**：未绑定的管理员会被拒绝（1018），
 * 必须先密码登录后在个人中心绑定。
 *
 * 回调地址与前台共用 `/auth/third-party/:key/callback`（平台通常只能登记一个），
 * 这里不再提供独立的 callback 路由。
 */
@Controller('admin/third-party')
export class AdminThirdPartyController {
  constructor(@Inject(ThirdPartyAuthService) private readonly service: ThirdPartyAuthService) {}

  /** 后台登录页可见平台（公开） */
  @Post('platforms')
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @RateLimit({ scope: 'third-party' })
  platforms() {
    return this.service.listLoginPlatforms('admin')
  }

  @Get(':key/authorize')
  @UseGuards(RateLimitGuard)
  @RateLimit({ scope: 'third-party' })
  async authorize(
    @Param('key') key: string,
    @Query('redirect') redirect: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const url = await this.service.createAuthorizeUrl({ key, identityType: 'admin', redirect })
    res.redirect(302, url)
  }

  @Post('exchange')
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @RateLimit({ scope: 'third-party' })
  exchange(@Body({ schema: ThirdPartyExchangeSchema }) input: ThirdPartyExchangeDto) {
    return this.service.exchange({ ticket: input.ticket, identityType: 'admin' })
  }
}
