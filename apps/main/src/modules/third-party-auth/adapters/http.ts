/**
 * 适配器内部共用的 JSON 请求工具。
 *
 * 只用于各平台固定的 userinfo / emails 端点（token 交换已由 `openid-client` 完成），
 * 统一超时与错误口径，避免每个适配器各写一份 fetch。
 */
const DEFAULT_TIMEOUT_MS = 10_000

export const fetchJsonWithBearer = async <T>(url: string, accessToken: string): Promise<T> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        // GitHub 要求非空 User-Agent，其它平台无副作用
        'User-Agent': 'billy-cli',
      },
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }
    return (await response.json()) as T
  } finally {
    clearTimeout(timer)
  }
}
