import * as client from 'openid-client'
import type { ThirdPartyAdapter, ThirdPartyProfile } from '../types.js'
import { fetchJsonWithBearer } from './http.js'

interface LarkUserInfoResponse {
  code: number
  msg?: string
  data?: {
    open_id?: string
    union_id?: string
    name?: string
    email?: string
    enterprise_email?: string
    avatar_url?: string
  }
}

/**
 * 飞书（Lark）：
 * - OAuth 2.0 + 自有 `user_info` 接口（非标准 OIDC）；
 * - 邮箱需要企业开通 `contact:user.email:readonly`，可能为空；
 * - 飞书返回 `email` 即视为企业身份已验证（没有单独的 verified 字段）；
 * - 未开启 PKCE，靠 state 兜底。
 */
export const larkAdapter: ThirdPartyAdapter = {
  key: 'lark',
  name: '飞书',
  scopes: ['contact:user.email:readonly', 'contact:user.employee_id:readonly'],
  supportsPkce: false,
  createConfiguration: ({ clientId, clientSecret }) =>
    new client.Configuration(
      {
        issuer: 'https://open.feishu.cn',
        authorization_endpoint: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize',
        token_endpoint: 'https://open.feishu.cn/open-apis/authen/v2/oauth/token',
        userinfo_endpoint: 'https://open.feishu.cn/open-apis/authen/v1/user_info',
      },
      clientId,
      clientSecret,
      client.ClientSecretPost(clientSecret),
    ),
  async fetchProfile({ accessToken }): Promise<ThirdPartyProfile> {
    const response = await fetchJsonWithBearer<LarkUserInfoResponse>(
      'https://open.feishu.cn/open-apis/authen/v1/user_info',
      accessToken,
    )
    const data = response.data
    if (response.code !== 0 || !data?.open_id) {
      throw new Error(`飞书用户信息获取失败${response.msg ? `: ${response.msg}` : ''}`)
    }
    // 飞书未开通邮箱权限时，email / enterprise_email 可能是空字符串（不是 null）：
    // 统一收敛成 null，避免「空串被当成已验证邮箱」
    const email = data.email?.trim() || data.enterprise_email?.trim() || null
    return {
      subject: data.open_id,
      email,
      // 飞书没有单独的邮箱验证字段：能拿到非空邮箱即视为企业已验证
      emailVerified: email !== null,
      name: data.name ?? null,
      avatar: data.avatar_url ?? null,
    }
  },
}
