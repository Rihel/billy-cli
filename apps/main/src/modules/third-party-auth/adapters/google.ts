import * as client from 'openid-client'
import type { ThirdPartyAdapter, ThirdPartyProfile } from '../types.js'
import { fetchJsonWithBearer } from './http.js'

interface GoogleUserInfo {
  sub: string
  email?: string
  email_verified?: boolean
  name?: string
  picture?: string
}

/**
 * Google OIDC：
 * - 标准 OIDC，支持 PKCE；
 * - `email_verified` 是自动绑定已有账号的前提（未验证一律不合并）；
 * - 用 userinfo 端点取资料，不解析 id_token（少一层签名校验依赖）。
 */
export const googleAdapter: ThirdPartyAdapter = {
  key: 'google',
  name: 'Google',
  scopes: ['openid', 'email', 'profile'],
  supportsPkce: true,
  createConfiguration: ({ clientId, clientSecret }) =>
    new client.Configuration(
      {
        issuer: 'https://accounts.google.com',
        authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        token_endpoint: 'https://oauth2.googleapis.com/token',
        userinfo_endpoint: 'https://openidconnect.googleapis.com/v1/userinfo',
      },
      clientId,
      clientSecret,
    ),
  async fetchProfile({ accessToken }): Promise<ThirdPartyProfile> {
    const info = await fetchJsonWithBearer<GoogleUserInfo>(
      'https://openidconnect.googleapis.com/v1/userinfo',
      accessToken,
    )
    return {
      subject: info.sub,
      email: info.email ?? null,
      emailVerified: info.email_verified === true,
      name: info.name ?? null,
      avatar: info.picture ?? null,
    }
  },
}
