import * as client from 'openid-client'
import type { ThirdPartyAdapter, ThirdPartyProfile } from '../types.js'
import { fetchJsonWithBearer } from './http.js'

const GITHUB_API = 'https://api.github.com'

interface GithubUser {
  id: number
  login: string
  name: string | null
  avatar_url: string | null
}

interface GithubEmail {
  email: string
  primary: boolean
  verified: boolean
}

/**
 * GitHub OAuth App：
 * - 纯 OAuth 2.0（不是 OIDC），没有 `id_token`，用户信息走 `/user` + `/user/emails`；
 * - OAuth App 不支持 PKCE，靠 state + 服务端换 token 兜底；
 * - 邮箱取 `primary` 且 `verified` 的那条（`user:email` scope）。
 */
export const githubAdapter: ThirdPartyAdapter = {
  key: 'github',
  name: 'GitHub',
  scopes: ['read:user', 'user:email'],
  supportsPkce: false,
  createConfiguration: ({ clientId, clientSecret }) =>
    new client.Configuration(
      {
        // GitHub 的 OAuth 回调会带 `iss=https://github.com/login/oauth`（RFC 9207），
        // openid-client 校验 `iss` 时用的是这里的 issuer；写成 `https://github.com` 会校验失败。
        issuer: 'https://github.com/login/oauth',
        authorization_endpoint: 'https://github.com/login/oauth/authorize',
        token_endpoint: 'https://github.com/login/oauth/access_token',
      },
      clientId,
      clientSecret,
      client.ClientSecretPost(clientSecret),
    ),
  async fetchProfile({ accessToken }): Promise<ThirdPartyProfile> {
    const [user, emails] = await Promise.all([
      fetchJsonWithBearer<GithubUser>(`${GITHUB_API}/user`, accessToken),
      fetchJsonWithBearer<GithubEmail[]>(`${GITHUB_API}/user/emails`, accessToken),
    ])
    const primary = emails.find((item) => item.primary) ?? emails.find((item) => item.verified)
    return {
      subject: String(user.id),
      email: primary?.email ?? null,
      emailVerified: primary?.verified === true,
      name: user.name ?? user.login,
      avatar: user.avatar_url,
    }
  },
}
