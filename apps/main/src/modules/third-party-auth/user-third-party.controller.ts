import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common'
import type { Request, Response } from 'express'
import { ConfigService } from '@nestjs/config'
import {
  ThirdPartyBindAuthorizeSchema,
  ThirdPartyCompleteEmailSchema,
  ThirdPartyExchangeSchema,
  ThirdPartyUnbindSchema,
} from '@repo/shared'
import type {
  ThirdPartyBindAuthorizeDto,
  ThirdPartyCompleteEmailDto,
  ThirdPartyExchangeDto,
  ThirdPartyUnbindDto,
} from '@repo/shared'
import { RateLimit, RateLimitGuard, currentUserId } from '../../common/security/index.js'
import { resolveServerConfig, type ServerConfig } from '../../config.js'
import { UserAuthGuard } from '../auth/user-auth.guard.js'
import { ThirdPartyAuthService } from './third-party-auth.service.js'

/**
 * 前台第三方登录（/auth/third-party/*）。
 *
 * 授权入口与回调是浏览器 302 跳转，协议上只能是 GET（仓库「业务路由 POST」的显式例外）；
 * 其余接口 POST + HTTP 200。登录前的路由全部限流。
 *
 * 回调地址**统一一个**（`/auth/third-party/:key/callback`），后台管理员的第三方登录也复用
 * 同一个回调：身份类型由 state 携带（多数平台只能登记一个回调 URL）。
 */
@Controller('auth/third-party')
export class UserThirdPartyController {
  private readonly server: ServerConfig

  constructor(
    @Inject(ThirdPartyAuthService) private readonly service: ThirdPartyAuthService,
    @Inject(ConfigService) config: ConfigService,
  ) {
    this.server = resolveServerConfig(config)
  }

  /** 登录页可见平台（公开，不含任何凭据） */
  @Post('platforms')
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @RateLimit({ scope: 'third-party' })
  platforms() {
    return this.service.listLoginPlatforms('user')
  }

  /** 发起授权：302 到平台授权页 */
  @Get(':key/authorize')
  @UseGuards(RateLimitGuard)
  @RateLimit({ scope: 'third-party' })
  async authorize(
    @Param('key') key: string,
    @Query('redirect') redirect: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const url = await this.service.createAuthorizeUrl({ key, identityType: 'user', redirect })
    res.redirect(302, url)
  }

  /** 平台回调（前台 / 后台共用）：消费 state → 换 token → 签发 → 302 回前端收尾页 */
  @Get(':key/callback')
  @UseGuards(RateLimitGuard)
  @RateLimit({ scope: 'third-party' })
  async callback(
    @Param('key') key: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const url = new URL(req.originalUrl, this.server.thirdPartyRedirectBaseUrl)
    const result = await this.service.handleCallback({ key, url })
    res.redirect(302, result.redirectUrl)
  }

  /** 一次性票据换登录态 */
  @Post('exchange')
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @RateLimit({ scope: 'third-party' })
  exchange(@Body({ schema: ThirdPartyExchangeSchema }) input: ThirdPartyExchangeDto) {
    return this.service.exchange({ ticket: input.ticket, identityType: 'user' })
  }

  /** 第三方账号没有邮箱：用户自己补邮箱后完成建号 */
  @Post('complete-email')
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @RateLimit({ scope: 'third-party' })
  completeEmail(
    @Body({ schema: ThirdPartyCompleteEmailSchema }) input: ThirdPartyCompleteEmailDto,
  ) {
    return this.service.completeEmail(input)
  }

  /* ---------- 已登录用户绑定 / 解绑 ---------- */

  @Post('bind/authorize')
  @HttpCode(200)
  @UseGuards(UserAuthGuard)
  bindAuthorize(
    @Body({ schema: ThirdPartyBindAuthorizeSchema }) input: ThirdPartyBindAuthorizeDto,
  ) {
    return this.service.createBindAuthorize({
      key: input.key,
      identityType: 'user',
      ownerId: currentUserId(),
      redirect: input.redirect,
    })
  }

  @Post('bind/list')
  @HttpCode(200)
  @UseGuards(UserAuthGuard)
  bindList() {
    return this.service.listBindings('user', currentUserId())
  }

  @Post('bind/remove')
  @HttpCode(200)
  @UseGuards(UserAuthGuard)
  bindRemove(@Body({ schema: ThirdPartyUnbindSchema }) input: ThirdPartyUnbindDto) {
    return this.service.unbind('user', currentUserId(), input.key)
  }
}
