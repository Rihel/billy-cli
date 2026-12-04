import { randomUUID } from 'node:crypto'
import * as client from 'openid-client'
import { AppLogger, EnvelopeCipher, RedisStore } from '@repo/kits'
import type { ThirdPartyPlatformEntity } from '@repo/db'
import {
  ThirdPartyPlatformStatus,
  UserStatus,
  type ThirdPartyBindListModel,
  type ThirdPartyIdentityTypeValue,
  type ThirdPartyLoginPlatformListModel,
  type ThirdPartyLoginPlatformModel,
  type ThirdPartyPlatformModel,
  type ThirdPartyPlatformUpdateDto,
  type ThirdPartyUserLoginResultModel,
  type ThirdPartyAdminLoginResultModel,
  type SuccessResultModel,
} from '@repo/shared'
import { Inject, Injectable } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { resolveServerConfig, type ServerConfig } from '../../config.js'
import { AdminService } from '../admin/admin.service.js'
import { AdminRepository } from '../admin/admin.repository.js'
import { AdminDisabledError, AdminNotFoundError } from '../admin/errors.js'
import { AuthService } from '../auth/auth.service.js'
import { UserNotFoundError } from '../user/errors.js'
import { UserDisabledError } from '../auth/errors.js'
import { UserRepository } from '../user/user.repository.js'
import { getThirdPartyAdapter } from './adapters/index.js'
import {
  ThirdPartyAccessDeniedError,
  ThirdPartyAdminNotBoundError,
  ThirdPartyAlreadyBoundError,
  ThirdPartyEmailTakenError,
  ThirdPartyInvalidStateError,
  ThirdPartyLastLoginMethodError,
  ThirdPartyOperationBusyError,
  ThirdPartyPlatformDisabledError,
  ThirdPartyPlatformNotFoundError,
  ThirdPartyProfileIncompleteError,
  ThirdPartySecretMissingError,
  ThirdPartyTicketInvalidError,
  ThirdPartyTokenExchangeFailedError,
} from './errors.js'
import { ThirdPartyIdentityRepository } from './third-party-identity.repository.js'
import { ThirdPartyPlatformRepository } from './third-party-platform.repository.js'
import type {
  StoredThirdPartyEmailTicket,
  StoredThirdPartyState,
  StoredThirdPartyTicket,
  ThirdPartyAdapter,
  ThirdPartyIntent,
  ThirdPartyProfile,
} from './types.js'

/** 授权状态有效期：足够用户完成第三方登录，过期即作废 */
const STATE_TTL_SECONDS = 10 * 60
/** 登录票据有效期：回调到前端收尾只有一跳 */
const TICKET_TTL_SECONDS = 60
/** 补邮箱票据有效期：留给用户输入的时间 */
const EMAIL_TICKET_TTL_SECONDS = 10 * 60

const stateKey = (state: string): string => `third-party:state:${state}`
const ticketKey = (ticket: string): string => `third-party:ticket:${ticket}`
const emailTicketKey = (ticket: string): string => `third-party:email:${ticket}`

/** 信封加密的 AAD：把密文与「它属于哪一行」绑定，防跨行搬运 */
const envelopeAad = (platform: { id: string; key: string }): string =>
  `third-party:${platform.id}:${platform.key}`

/** 站内相对路径校验：只接受以单个 `/` 开头的路径，拒绝 `//evil.com` 与绝对地址 */
const normalizeRedirect = (value: string | undefined, fallback: string): string => {
  if (!value || !value.startsWith('/') || value.startsWith('//')) return fallback
  return value
}

@Injectable()
export class ThirdPartyAuthService {
  private readonly server: ServerConfig
  private readonly cipher: EnvelopeCipher

  constructor(
    @Inject(ThirdPartyPlatformRepository)
    private readonly platforms: ThirdPartyPlatformRepository,
    @Inject(ThirdPartyIdentityRepository)
    private readonly identities: ThirdPartyIdentityRepository,
    @Inject(UserRepository) private readonly users: UserRepository,
    @Inject(AdminRepository) private readonly admins: AdminRepository,
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(AdminService) private readonly adminService: AdminService,
    @Inject(RedisStore) private readonly redis: RedisStore,
    @Inject(AppLogger) private readonly logger: AppLogger,
    @Inject(ConfigService) config: ConfigService,
  ) {
    this.server = resolveServerConfig(config)
    const credential = config.get<{ keys: Record<string, string>; current: string }>('credential')
    this.cipher = new EnvelopeCipher({
      keys: credential?.keys ?? {},
      current: credential?.current ?? 'v1',
    })
  }

  /* ==================== 登录页 / 后台管理 ==================== */

  /** 登录页可见平台：启用 + 对当前身份类型开放 */
  async listLoginPlatforms(
    identityType: ThirdPartyIdentityTypeValue,
  ): Promise<ThirdPartyLoginPlatformListModel> {
    const all = await this.platforms.findAll()
    const items: ThirdPartyLoginPlatformModel[] = all
      .filter(
        (platform) =>
          platform.status === ThirdPartyPlatformStatus.Enabled &&
          (identityType === 'user' ? platform.supportsUser : platform.supportsAdmin),
      )
      .map((platform) => ({
        key: platform.key as ThirdPartyLoginPlatformModel['key'],
        name: platform.name,
      }))
    return { items }
  }

  /** 后台平台配置列表（只回 `hasSecret`，不返回 secret 或密文） */
  async listPlatforms(): Promise<ThirdPartyPlatformModel[]> {
    const all = await this.platforms.findAll()
    return all.map((platform) => this.toPlatformModel(platform))
  }

  /** 后台更新平台配置：省略字段 = 不改；`clientSecret` 给空串 = 清空 */
  async updatePlatform(input: ThirdPartyPlatformUpdateDto): Promise<ThirdPartyPlatformModel> {
    const platform = await this.platforms.findById(input.id)
    if (!platform) throw new ThirdPartyPlatformNotFoundError(input.id)

    let clientSecret = platform.clientSecret
    if (input.clientSecret !== undefined) {
      const plain = input.clientSecret.trim()
      if (plain === '') {
        clientSecret = null
      } else {
        if (!this.cipher.configured) {
          throw new ThirdPartySecretMissingError('服务端未配置凭据加密主密钥')
        }
        clientSecret = this.cipher.seal(plain, envelopeAad(platform))
      }
    }

    const nextClientId = input.clientId !== undefined ? input.clientId : platform.clientId
    const nextStatus = input.status ?? platform.status
    if (nextStatus === ThirdPartyPlatformStatus.Enabled && (!nextClientId || !clientSecret)) {
      throw new ThirdPartySecretMissingError('启用前必须配置 Client ID 与 Client Secret')
    }

    const updated = await this.platforms.update(platform.id, {
      clientId: nextClientId,
      clientSecret,
      supportsUser: input.supportsUser ?? platform.supportsUser,
      supportsAdmin: input.supportsAdmin ?? platform.supportsAdmin,
      status: nextStatus,
      sort: input.sort ?? platform.sort,
    })
    if (!updated) throw new ThirdPartyPlatformNotFoundError(input.id)
    this.logger.log('第三方登录：平台配置已更新', { key: updated.key })
    return this.toPlatformModel(updated)
  }

  /* ==================== 授权 / 回调 ==================== */

  /** 登录发起：构造 state + PKCE，返回平台授权地址 */
  async createAuthorizeUrl(input: {
    key: string
    identityType: ThirdPartyIdentityTypeValue
    intent?: ThirdPartyIntent
    ownerId?: string
    redirect?: string
  }): Promise<string> {
    const intent = input.intent ?? 'login'
    const platform = await this.requirePlatform(input.key, input.identityType)
    const adapter = this.adapterOf(platform.key)
    const configuration = this.buildConfiguration(platform, adapter)

    const state = client.randomState()
    const codeVerifier = client.randomPKCECodeVerifier()
    const parameters: Record<string, string> = {
      redirect_uri: this.callbackUrl(platform.key),
      scope: adapter.scopes.join(' '),
      state,
    }
    if (adapter.supportsPkce) {
      parameters.code_challenge = await client.calculatePKCECodeChallenge(codeVerifier)
      parameters.code_challenge_method = 'S256'
    }
    const authorizationUrl = client.buildAuthorizationUrl(configuration, parameters)

    const fallback = input.identityType === 'user' ? '/' : '/main/dashboard'
    const stored: StoredThirdPartyState = {
      platformKey: platform.key,
      identityType: input.identityType,
      intent,
      ownerId: input.ownerId,
      redirect: normalizeRedirect(input.redirect, fallback),
      codeVerifier,
      createdAt: Date.now(),
    }
    await this.redis.setJson(stateKey(state), stored, STATE_TTL_SECONDS)
    // state / codeVerifier 不进日志：它们是一次性敏感值
    this.logger.log('第三方登录：发起授权', {
      key: platform.key,
      identityType: input.identityType,
      intent,
      redirect: stored.redirect,
      pkce: adapter.supportsPkce,
      ownerId: input.ownerId,
    })
    return authorizationUrl.href
  }

  /** 绑定发起：已登录身份绑定第三方账号 */
  async createBindAuthorize(input: {
    key: string
    identityType: ThirdPartyIdentityTypeValue
    ownerId: string
    redirect?: string
  }): Promise<{ url: string }> {
    const url = await this.createAuthorizeUrl({
      key: input.key,
      identityType: input.identityType,
      intent: 'bind',
      ownerId: input.ownerId,
      redirect: input.redirect,
    })
    this.logger.log('第三方登录：发起绑定授权', {
      key: input.key,
      identityType: input.identityType,
      ownerId: input.ownerId,
    })
    return { url }
  }

  /**
   * 回调处理：消费 state → code 换 token → 拉 userinfo → 建号/绑定/签发 →
   * 生成一次性票据并返回前端收尾地址。
   *
   * 回调地址**统一为 `/auth/third-party/:key/callback`**（不区分前台 / 后台）：
   * 多数平台（如 GitHub OAuth App）只能登记一个回调地址，身份类型从 state 里取。
   * 失败也返回前端收尾地址（带 `error`），由页面展示原因，不把 JSON 错误抛给浏览器。
   */
  async handleCallback(input: { key: string; url: URL }): Promise<{ redirectUrl: string }> {
    let identityType: ThirdPartyIdentityTypeValue = 'user'
    let redirect = '/'
    try {
      this.logger.log('第三方登录：收到授权回调', {
        key: input.key,
        hasCode: Boolean(input.url.searchParams.get('code')),
        hasState: Boolean(input.url.searchParams.get('state')),
        error: input.url.searchParams.get('error'),
      })
      const stateValue = input.url.searchParams.get('state')
      if (!stateValue) throw new ThirdPartyInvalidStateError()

      const key = stateKey(stateValue)
      const stored = await this.redis.getJson<StoredThirdPartyState>(key)
      if (!stored) {
        this.logger.warn('第三方登录：授权状态无效或已过期', { key: input.key })
        throw new ThirdPartyInvalidStateError()
      }
      // 一次性消费：先删再看，失败也不允许重放
      await this.redis.del(key)
      identityType = stored.identityType
      redirect = stored.redirect
      if (stored.platformKey !== input.key) throw new ThirdPartyInvalidStateError()
      this.logger.log('第三方登录：授权状态校验通过', {
        key: input.key,
        identityType: stored.identityType,
        intent: stored.intent,
        platform: stored.platformKey,
      })

      if (input.url.searchParams.get('error')) {
        this.logger.warn('第三方登录：用户在平台侧拒绝授权', {
          key: input.key,
          error: input.url.searchParams.get('error'),
        })
        throw new ThirdPartyAccessDeniedError()
      }

      const platform = await this.requirePlatform(input.key, stored.identityType)
      const adapter = this.adapterOf(platform.key)
      const configuration = this.buildConfiguration(platform, adapter)

      let tokens: client.TokenEndpointResponse
      try {
        const checks: client.AuthorizationCodeGrantChecks = { expectedState: stateValue }
        if (adapter.supportsPkce) checks.pkceCodeVerifier = stored.codeVerifier
        tokens = await client.authorizationCodeGrant(configuration, input.url, checks)
      } catch (error) {
        this.logger.warn('第三方登录：换取访问令牌失败', {
          key: input.key,
          reason: error instanceof Error ? error.message : undefined,
        })
        throw new ThirdPartyTokenExchangeFailedError()
      }
      const accessToken = tokens.access_token
      if (!accessToken) throw new ThirdPartyTokenExchangeFailedError()

      let profile: ThirdPartyProfile
      try {
        profile = await adapter.fetchProfile({ accessToken })
      } catch (error) {
        this.logger.warn('第三方登录：获取用户信息失败', {
          key: input.key,
          reason: error instanceof Error ? error.message : undefined,
        })
        throw new ThirdPartyProfileIncompleteError(
          error instanceof Error ? error.message : undefined,
        )
      }
      if (!profile.subject) throw new ThirdPartyProfileIncompleteError('缺少第三方账号标识')
      this.logger.log('第三方登录：已获取用户信息', {
        key: platform.key,
        identityType: stored.identityType,
        subject: profile.subject,
        hasEmail: Boolean(profile.email),
        emailVerified: profile.emailVerified,
      })

      if (stored.intent === 'bind') {
        const ownerId = stored.ownerId
        if (!ownerId) throw new ThirdPartyInvalidStateError()
        await this.bindIdentity(platform, stored.identityType, ownerId, profile)
        this.logger.log('第三方登录：绑定成功', {
          key: platform.key,
          identityType: stored.identityType,
          ownerId,
        })
        return { redirectUrl: this.frontendUrl(stored.identityType, stored.redirect, 'bind=ok') }
      }

      // 前台用户没拿到邮箱：不直接拒绝，签发「补邮箱」票据，由用户在收尾页自己填。
      // **先看是否已有绑定**：已经绑过的账号（第一次补完邮箱建的号）再次登录时直接走登录，
      // 不能因为飞书仍然不返回邮箱就再让人补一次。
      const existingIdentity = await this.identities.findBySubject(
        platform.id,
        stored.identityType,
        profile.subject,
      )
      if (
        !existingIdentity &&
        stored.identityType === 'user' &&
        stored.intent === 'login' &&
        (!profile.email || !profile.emailVerified)
      ) {
        const emailTicket = randomUUID()
        const storedEmailTicket: StoredThirdPartyEmailTicket = {
          platformId: platform.id,
          platformKey: platform.key,
          subject: profile.subject,
          name: profile.name,
          avatar: profile.avatar,
          redirect: stored.redirect,
        }
        await this.redis.setJson(
          emailTicketKey(emailTicket),
          storedEmailTicket,
          EMAIL_TICKET_TTL_SECONDS,
        )
        this.logger.log('第三方登录：缺少邮箱，引导用户补充', {
          key: platform.key,
          subject: profile.subject,
        })
        return {
          redirectUrl: this.frontendUrl('user', stored.redirect, `needEmail=${emailTicket}`),
        }
      }

      const ownerId = await this.resolveLoginOwner(platform, stored.identityType, profile)
      const result =
        stored.identityType === 'user'
          ? await this.authService.issueSession(ownerId)
          : await this.adminService.issueSession(ownerId)
      this.logger.log('第三方登录：登录成功', {
        key: platform.key,
        identityType: stored.identityType,
        ownerId,
      })

      const ticket = randomUUID()
      const storedTicket: StoredThirdPartyTicket = {
        token: result.token,
        identityType: stored.identityType,
        ownerId,
      }
      await this.redis.setJson(ticketKey(ticket), storedTicket, TICKET_TTL_SECONDS)
      this.logger.log('第三方登录：已签发一次性票据', {
        key: platform.key,
        identityType: stored.identityType,
        ownerId,
      })
      return {
        redirectUrl: this.frontendUrl(stored.identityType, stored.redirect, `ticket=${ticket}`),
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '第三方登录失败'
      this.logger.warn('第三方登录：回调处理失败', {
        key: input.key,
        identityType,
        reason: message,
      })
      return {
        redirectUrl: this.frontendUrl(
          identityType,
          redirect,
          `error=${encodeURIComponent(message)}`,
        ),
      }
    }
  }

  /**
   * 前端收尾：一次性票据换登录态。
   *
   * 票据用 Redis `GETDEL` **原子消费**：同一张票只能被兑换一次。
   * 前端 StrictMode 的重复 effect 由 finish 页的请求去重处理；
   * 刷新收尾页会因票据已消费而提示重新登录，不保留可在 TTL 内重放的窗口。
   */
  async exchange(input: {
    ticket: string
    identityType: ThirdPartyIdentityTypeValue
  }): Promise<ThirdPartyUserLoginResultModel | ThirdPartyAdminLoginResultModel> {
    const stored = await this.redis.getDelJson<StoredThirdPartyTicket>(ticketKey(input.ticket))
    if (!stored) {
      this.logger.warn('第三方登录：票据无效或已过期', { identityType: input.identityType })
      throw new ThirdPartyTicketInvalidError()
    }
    if (stored.identityType !== input.identityType) {
      this.logger.warn('第三方登录：票据身份类型不匹配', {
        ticketType: stored.identityType,
        requestedType: input.identityType,
      })
      throw new ThirdPartyTicketInvalidError()
    }
    this.logger.log('第三方登录：票据兑换登录态成功', {
      identityType: input.identityType,
      ownerId: stored.ownerId,
    })

    if (input.identityType === 'user') {
      const user = await this.authService.getMe({ userId: stored.ownerId })
      return { token: stored.token, user }
    }
    const admin = await this.adminService.getMe({ adminId: stored.ownerId })
    return { token: stored.token, admin }
  }

  /**
   * 第三方账号没有邮箱时，由用户自己补一个邮箱完成建号。
   *
   * 安全口径：**填的邮箱已注册就拒绝**，不自动绑定已有账号 ——
   * 否则任何人用飞书登录后填别人的邮箱就能接管别人账号。
   * 想用第三方登录已有账号，必须先密码登录、在个人中心绑定。
   */
  async completeEmail(input: {
    ticket: string
    email: string
  }): Promise<ThirdPartyUserLoginResultModel> {
    // 原子消费：两个并发请求只有一个能拿到票据，另一个按「票据无效」处理
    const stored = await this.redis.getDelJson<StoredThirdPartyEmailTicket>(
      emailTicketKey(input.ticket),
    )
    if (!stored) {
      this.logger.warn('第三方登录：补邮箱票据无效或已过期')
      throw new ThirdPartyTicketInvalidError()
    }

    const email = input.email.trim()
    const existing = await this.users.findByEmail(email)
    if (existing) {
      this.logger.warn('第三方登录：补充的邮箱已被注册，拒绝自动绑定', { email })
      throw new ThirdPartyEmailTakenError(email)
    }

    // 该第三方身份已被绑定（并发 / 重复提交）时不再建号，避免建出孤立账号
    const existingIdentity = await this.identities.findBySubject(
      stored.platformId,
      'user',
      stored.subject,
    )
    if (existingIdentity) {
      this.logger.warn('第三方登录：补邮箱时该平台身份已被绑定', {
        key: stored.platformKey,
      })
      throw new ThirdPartyAlreadyBoundError(stored.platformKey)
    }

    const user = await this.users.create({
      email,
      password: null,
      realName: stored.name,
      avatar: stored.avatar,
      status: UserStatus.Enabled,
    })
    try {
      await this.createIdentity(
        { id: stored.platformId, key: stored.platformKey },
        'user',
        user.id,
        {
          subject: stored.subject,
          email,
          // 用户自填的邮箱没有经过验证，快照里如实记 false
          emailVerified: false,
          name: stored.name,
          avatar: stored.avatar,
        },
      )
    } catch (error) {
      // 身份绑定失败：回滚刚建的用户，避免留下没有任何登录方式的孤立账号
      await this.users.remove(user.id).catch(() => undefined)
      throw error
    }
    const result = await this.authService.issueSession(user.id)
    this.logger.log('第三方登录：补充邮箱后建号并登录成功', {
      key: stored.platformKey,
      ownerId: user.id,
    })
    return result
  }

  /* ==================== 绑定管理 ==================== */

  async listBindings(
    identityType: ThirdPartyIdentityTypeValue,
    ownerId: string,
  ): Promise<ThirdPartyBindListModel> {
    const rows = await this.identities.listByOwner(identityType, ownerId)
    if (rows.length === 0) return { items: [] }
    const all = await this.platforms.findAll()
    const byId = new Map(all.map((platform) => [platform.id, platform]))
    const items: ThirdPartyBindListModel['items'] = []
    for (const row of rows) {
      const platform = byId.get(row.platformId)
      if (!platform) continue
      items.push({
        key: platform.key as ThirdPartyBindListModel['items'][number]['key'],
        name: platform.name,
        boundAt: row.createdAt,
      })
    }
    return { items }
  }

  async unbind(
    identityType: ThirdPartyIdentityTypeValue,
    ownerId: string,
    key: string,
  ): Promise<SuccessResultModel> {
    // 同一账号的解绑串行化：并发两次解绑可能各自看到对方的绑定仍存在，
    // 都通过「至少保留一种登录方式」检查后把绑定删光（issue #4）。
    const lockKey = `third-party:unbind:${identityType}:${ownerId}`
    const lockToken = await this.acquireUnbindLock(lockKey)
    try {
      const platform = await this.platforms.findByKey(key)
      if (!platform) throw new ThirdPartyPlatformNotFoundError(key)
      const identity = await this.identities.findByOwner(platform.id, identityType, ownerId)
      if (!identity) {
        this.logger.log('第三方登录：未找到绑定，跳过解绑', { key, identityType, ownerId })
        return { success: true }
      }

      const remaining = (await this.identities.listByOwner(identityType, ownerId)).filter(
        (row) => row.id !== identity.id,
      )
      await this.assertLoginMethodRemains(identityType, ownerId, remaining.length)
      await this.identities.remove(identity.id)
      this.logger.log('第三方登录：解绑成功', {
        key,
        identityType,
        ownerId,
        remainingBindings: remaining.length,
      })
      return { success: true }
    } finally {
      await this.redis.releaseLock(lockKey, lockToken)
    }
  }

  /** 解绑锁：短暂重试后仍拿不到就报「操作处理中」，不无限等待 */
  private async acquireUnbindLock(lockKey: string): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const token = await this.redis.acquireLock(lockKey, 10)
      if (token) return token
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new ThirdPartyOperationBusyError()
  }

  /* ==================== 内部 ==================== */

  private adapterOf(key: string): ThirdPartyAdapter {
    const adapter = getThirdPartyAdapter(key)
    if (!adapter) throw new ThirdPartyPlatformNotFoundError(key)
    return adapter
  }

  private async requirePlatform(
    key: string,
    identityType: ThirdPartyIdentityTypeValue,
  ): Promise<ThirdPartyPlatformEntity> {
    const platform = await this.platforms.findByKey(key)
    if (!platform) {
      this.logger.warn('第三方登录：平台不存在', { key, identityType })
      throw new ThirdPartyPlatformNotFoundError(key)
    }
    if (
      platform.status !== ThirdPartyPlatformStatus.Enabled ||
      (identityType === 'user' && !platform.supportsUser) ||
      (identityType === 'admin' && !platform.supportsAdmin)
    ) {
      this.logger.warn('第三方登录：平台已停用或未开放当前身份类型', {
        key,
        identityType,
        status: platform.status,
        supportsUser: platform.supportsUser,
        supportsAdmin: platform.supportsAdmin,
      })
      throw new ThirdPartyPlatformDisabledError(key)
    }
    return platform
  }

  private buildConfiguration(
    platform: ThirdPartyPlatformEntity,
    adapter: ThirdPartyAdapter,
  ): client.Configuration {
    if (!platform.clientId || !platform.clientSecret) {
      this.logger.warn('第三方登录：平台凭据未配置', {
        key: platform.key,
        hasClientId: Boolean(platform.clientId),
        hasSecret: Boolean(platform.clientSecret),
      })
      throw new ThirdPartySecretMissingError('平台尚未配置 Client ID 或 Client Secret')
    }
    if (!this.cipher.configured) {
      this.logger.warn('第三方登录：凭据加密主密钥未配置', { key: platform.key })
      throw new ThirdPartySecretMissingError('服务端未配置凭据加密主密钥')
    }
    let clientSecret: string
    try {
      clientSecret = this.cipher.open<string>(platform.clientSecret, envelopeAad(platform))
    } catch {
      this.logger.warn('第三方登录：Client Secret 解密失败', { key: platform.key })
      throw new ThirdPartySecretMissingError('Client Secret 解密失败')
    }
    return adapter.createConfiguration({ clientId: platform.clientId, clientSecret })
  }

  /**
   * 平台回调地址：统一一个（不区分前台 / 后台）。
   *
   * 多数平台只能登记一个回调 URL（GitHub OAuth App 就是单值），
   * 身份类型由 state 携带，回调后再按它签发 / 回跳。
   */
  private callbackUrl(key: string): string {
    const base = this.server.thirdPartyRedirectBaseUrl.replace(/\/+$/, '')
    return `${base}/auth/third-party/${key}/callback`
  }

  private frontendUrl(
    identityType: ThirdPartyIdentityTypeValue,
    redirect: string,
    query: string,
  ): string {
    const base =
      identityType === 'user'
        ? this.server.appUrl.replace(/\/+$/, '')
        : this.server.adminUrl.replace(/\/+$/, '')
    return `${base}/auth/third-party/finish?${query}&next=${encodeURIComponent(redirect)}`
  }

  private toPlatformModel(platform: ThirdPartyPlatformEntity): ThirdPartyPlatformModel {
    return {
      id: platform.id,
      key: platform.key as ThirdPartyPlatformModel['key'],
      name: platform.name,
      provider: platform.provider,
      clientId: platform.clientId,
      supportsUser: platform.supportsUser,
      supportsAdmin: platform.supportsAdmin,
      status: platform.status as ThirdPartyPlatformModel['status'],
      sort: platform.sort,
      hasSecret: Boolean(platform.clientSecret),
      callbackUrl: this.callbackUrl(platform.key),
      createdAt: platform.createdAt,
      updatedAt: platform.updatedAt,
    }
  }

  /** 登录态解析：已有绑定直接登录；管理员只允许绑定；用户按邮箱策略建号/合并 */
  private async resolveLoginOwner(
    platform: { id: string; key: string },
    identityType: ThirdPartyIdentityTypeValue,
    profile: ThirdPartyProfile,
  ): Promise<string> {
    const existing = await this.identities.findBySubject(platform.id, identityType, profile.subject)
    if (existing) {
      this.logger.log('第三方登录：已有绑定，直接登录', {
        key: platform.key,
        identityType,
        ownerId: existing.ownerId,
      })
      await this.assertOwnerEnabled(identityType, existing.ownerId)
      return existing.ownerId
    }

    // 管理员是特权身份：不自动建号、不按邮箱合并，必须先密码登录后绑定
    if (identityType === 'admin') {
      this.logger.warn('第三方登录：管理员未绑定该平台', {
        key: platform.key,
        subject: profile.subject,
      })
      throw new ThirdPartyAdminNotBoundError(platform.key)
    }

    // 用户：只认已验证邮箱，避免把未验证邮箱当成身份
    if (!profile.email || !profile.emailVerified) {
      this.logger.warn('第三方登录：邮箱缺失或未验证', {
        key: platform.key,
        hasEmail: Boolean(profile.email),
        emailVerified: profile.emailVerified,
      })
      throw new ThirdPartyProfileIncompleteError('邮箱缺失或未验证，无法建号或绑定')
    }

    const user = await this.users.findByEmail(profile.email)
    if (user) {
      if (user.status !== UserStatus.Enabled) {
        this.logger.warn('第三方登录：账号已禁用', {
          key: platform.key,
          ownerId: user.id,
        })
        throw new UserDisabledError(user.email)
      }
      await this.createIdentity(platform, identityType, user.id, profile)
      this.logger.log('第三方登录：按邮箱自动绑定已有账号', {
        key: platform.key,
        ownerId: user.id,
      })
      return user.id
    }

    const created = await this.users.create({
      email: profile.email,
      password: null,
      realName: profile.name,
      avatar: profile.avatar,
      status: UserStatus.Enabled,
    })
    await this.createIdentity(platform, identityType, created.id, profile)
    this.logger.log('第三方登录：自动创建新用户', {
      key: platform.key,
      ownerId: created.id,
    })
    return created.id
  }

  private async bindIdentity(
    platform: { id: string; key: string },
    identityType: ThirdPartyIdentityTypeValue,
    ownerId: string,
    profile: ThirdPartyProfile,
  ): Promise<void> {
    const bySubject = await this.identities.findBySubject(
      platform.id,
      identityType,
      profile.subject,
    )
    if (bySubject && bySubject.ownerId !== ownerId) {
      this.logger.warn('第三方登录：该平台身份已被其他账号绑定', {
        key: platform.key,
        identityType,
        subject: profile.subject,
        ownerId: bySubject.ownerId,
      })
      throw new ThirdPartyAlreadyBoundError(platform.key)
    }
    if (bySubject && bySubject.ownerId === ownerId) return

    const byOwner = await this.identities.findByOwner(platform.id, identityType, ownerId)
    if (byOwner && byOwner.subject !== profile.subject) {
      this.logger.warn('第三方登录：当前账号已绑定该平台其他身份', {
        key: platform.key,
        identityType,
        ownerId,
      })
      throw new ThirdPartyAlreadyBoundError(platform.key)
    }
    if (byOwner) return

    await this.createIdentity(platform, identityType, ownerId, profile)
  }

  private async createIdentity(
    platform: { id: string; key: string },
    identityType: ThirdPartyIdentityTypeValue,
    ownerId: string,
    profile: ThirdPartyProfile,
  ): Promise<void> {
    try {
      await this.identities.create({
        platformId: platform.id,
        identityType,
        ownerId,
        subject: profile.subject,
        email: profile.email,
        nickname: profile.name,
        avatar: profile.avatar,
      })
    } catch (error) {
      // 唯一索引冲突：重查并**校验归属**。只有记录确实属于当前 owner 才按幂等成功；
      // 属于别人时必须明确报「已被绑定」，不能把两边的绑定流程都当成功（issue #4）。
      const again = await this.identities.findBySubject(platform.id, identityType, profile.subject)
      if (!again) throw error
      if (again.ownerId !== ownerId) {
        this.logger.warn('第三方登录：该平台身份已被其他账号绑定', {
          key: platform.key,
          identityType,
          ownerId,
          boundOwnerId: again.ownerId,
        })
        throw new ThirdPartyAlreadyBoundError(platform.key)
      }
    }
  }

  private async assertOwnerEnabled(
    identityType: ThirdPartyIdentityTypeValue,
    ownerId: string,
  ): Promise<void> {
    if (identityType === 'user') {
      const user = await this.users.findById(ownerId)
      if (!user) throw new UserNotFoundError(ownerId)
      if (user.status !== UserStatus.Enabled) throw new UserDisabledError(user.email)
      return
    }
    const admin = await this.admins.findById(ownerId)
    if (!admin) throw new AdminNotFoundError(ownerId)
    if (admin.status !== UserStatus.Enabled) throw new AdminDisabledError(admin.email)
  }

  /** 解绑前校验：至少保留一种登录方式（密码或其他第三方绑定） */
  private async assertLoginMethodRemains(
    identityType: ThirdPartyIdentityTypeValue,
    ownerId: string,
    remainingBindings: number,
  ): Promise<void> {
    if (identityType === 'user') {
      const user = await this.users.findById(ownerId)
      if (user?.password) return
      if (remainingBindings > 0) return
      throw new ThirdPartyLastLoginMethodError()
    }
    const admin = await this.admins.findById(ownerId)
    if (admin?.password) return
    if (remainingBindings > 0) return
    throw new ThirdPartyLastLoginMethodError()
  }
}
