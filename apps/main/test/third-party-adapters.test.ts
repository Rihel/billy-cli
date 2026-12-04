import { afterEach, describe, expect, it, vi } from 'vitest'
import { githubAdapter } from '../src/modules/third-party-auth/adapters/github.js'
import { googleAdapter } from '../src/modules/third-party-auth/adapters/google.js'
import { larkAdapter } from '../src/modules/third-party-auth/adapters/lark.js'

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('GitHub 适配器', () => {
  it('subject 用数字 id，邮箱取 primary + verified', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse({
            id: 42,
            login: 'octo',
            name: 'Octo Cat',
            avatar_url: 'https://example.com/a.png',
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse([
            { email: 'old@example.com', primary: false, verified: true },
            { email: 'main@example.com', primary: true, verified: true },
          ]),
        ),
    )

    const profile = await githubAdapter.fetchProfile({ accessToken: 'token' })
    expect(profile).toEqual({
      subject: '42',
      email: 'main@example.com',
      emailVerified: true,
      name: 'Octo Cat',
      avatar: 'https://example.com/a.png',
    })
  })

  it('没有 primary 时退到第一条 verified', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ id: 7, login: 'octo', name: null, avatar_url: null }))
        .mockResolvedValueOnce(
          jsonResponse([
            { email: 'unverified@example.com', primary: false, verified: false },
            { email: 'verified@example.com', primary: false, verified: true },
          ]),
        ),
    )

    const profile = await githubAdapter.fetchProfile({ accessToken: 'token' })
    expect(profile.email).toBe('verified@example.com')
    expect(profile.emailVerified).toBe(true)
    // 昵称缺失时回落登录名
    expect(profile.name).toBe('octo')
  })

  it('邮箱未验证时 emailVerified=false（调用方据此拒绝自动绑定）', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse({ id: 7, login: 'octo', name: 'Octo', avatar_url: null }),
        )
        .mockResolvedValueOnce(
          jsonResponse([{ email: 'pending@example.com', primary: true, verified: false }]),
        ),
    )

    const profile = await githubAdapter.fetchProfile({ accessToken: 'token' })
    expect(profile.emailVerified).toBe(false)
  })
})

describe('Google 适配器', () => {
  it('subject 用 sub，email_verified 透传', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        jsonResponse({
          sub: 'google-sub',
          email: 'google@example.com',
          email_verified: true,
          name: 'Google User',
          picture: 'https://example.com/g.png',
        }),
      ),
    )

    const profile = await googleAdapter.fetchProfile({ accessToken: 'token' })
    expect(profile).toEqual({
      subject: 'google-sub',
      email: 'google@example.com',
      emailVerified: true,
      name: 'Google User',
      avatar: 'https://example.com/g.png',
    })
  })

  it('email_verified 缺失按未验证处理', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(jsonResponse({ sub: 'google-sub', email: 'g@example.com' })),
    )

    const profile = await googleAdapter.fetchProfile({ accessToken: 'token' })
    expect(profile.emailVerified).toBe(false)
  })
})

describe('飞书适配器', () => {
  it('subject 用 open_id，有邮箱即视为已验证', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            open_id: 'ou_xxx',
            name: '飞书用户',
            email: 'lark@example.com',
            avatar_url: 'https://example.com/l.png',
          },
        }),
      ),
    )

    const profile = await larkAdapter.fetchProfile({ accessToken: 'token' })
    expect(profile).toEqual({
      subject: 'ou_xxx',
      email: 'lark@example.com',
      emailVerified: true,
      name: '飞书用户',
      avatar: 'https://example.com/l.png',
    })
  })

  it('邮箱为空时 email=null、emailVerified=false', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse({ code: 0, data: { open_id: 'ou_xxx', name: '飞书用户' } }),
        ),
    )

    const profile = await larkAdapter.fetchProfile({ accessToken: 'token' })
    expect(profile.email).toBeNull()
    expect(profile.emailVerified).toBe(false)
  })

  it('邮箱是空字符串时同样按未验证处理（飞书未开通邮箱权限的形状）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: { open_id: 'ou_xxx', name: '飞书用户', email: '', enterprise_email: '' },
        }),
      ),
    )

    const profile = await larkAdapter.fetchProfile({ accessToken: 'token' })
    expect(profile.email).toBeNull()
    expect(profile.emailVerified).toBe(false)
  })

  it('飞书返回非 0 code 时报错，避免把空身份当成功', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(jsonResponse({ code: 99991663, msg: 'token 无效' })),
    )

    await expect(larkAdapter.fetchProfile({ accessToken: 'token' })).rejects.toThrow(
      '飞书用户信息获取失败',
    )
  })
})
