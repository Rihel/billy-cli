/**
 * 三方登录平台申请指南（管理页「填写指南」弹窗的内容）。
 *
 * 只描述「去哪个后台、点哪里、填什么」，具体回调地址从当前平台配置动态取，
 * 避免指南与 `THIRD_PARTY_REDIRECT_BASE_URL` 的实际值脱节。
 */
export type ThirdPartyGuideKey = 'github' | 'google' | 'lark'

export interface ThirdPartyGuideStep {
  text: string
  /** 这一步对应的平台页面（可选，渲染成「打开 →」链接） */
  url?: string
}

export interface ThirdPartyGuide {
  key: ThirdPartyGuideKey
  title: string
  /** 平台后台入口 */
  entry: { label: string; url: string }
  /** 申请步骤（每步可带直达链接） */
  steps: ThirdPartyGuideStep[]
  /** 需要在平台申请的权限 / scope */
  scopes: string[]
  /** 注意事项 */
  notes: string[]
}

export const THIRD_PARTY_GUIDES: ThirdPartyGuide[] = [
  {
    key: 'github',
    title: 'GitHub',
    entry: {
      label: 'GitHub → Settings → Developer settings',
      url: 'https://github.com/settings/developers',
    },
    steps: [
      {
        text: '打开 OAuth Apps（推荐；GitHub App 也能用，但需要额外配邮箱权限）',
        url: 'https://github.com/settings/developers',
      },
      {
        text: '点 New OAuth App',
        url: 'https://github.com/settings/applications/new',
      },
      {
        text: 'Application name 填 billy-cli，Homepage URL 填前台地址（如 http://localhost:9840）',
      },
      { text: 'Authorization callback URL 填右侧「回调地址」' },
      {
        text: '创建后复制 Client ID；点 Generate a new client secret 生成 Client Secret（只显示一次）',
      },
      { text: '回到本页点「编辑」，填入 Client ID / Client Secret，勾选支持范围并启用' },
    ],
    scopes: ['read:user', 'user:email'],
    notes: [
      'GitHub App 需要把 Account permissions → Email addresses 设为 Read-only，否则拿不到已验证邮箱。',
      'GitHub 回调会带 iss 参数，代码已按 https://github.com/login/oauth 适配。',
    ],
  },
  {
    key: 'google',
    title: 'Google',
    entry: {
      label: 'Google Cloud Console → APIs & Services → Credentials',
      url: 'https://console.cloud.google.com/apis/credentials',
    },
    steps: [
      {
        text: '创建（或选择）一个项目',
        url: 'https://console.cloud.google.com/projectcreate',
      },
      {
        text: '配置 OAuth consent screen：User type 选 External，填应用名与支持邮箱',
        url: 'https://console.cloud.google.com/apis/credentials/consent',
      },
      {
        text: 'Credentials → Create credentials → OAuth client ID → Web application',
        url: 'https://console.cloud.google.com/apis/credentials',
      },
      { text: 'Authorized redirect URIs 填右侧「回调地址」' },
      { text: '创建后复制 Client ID / Client Secret' },
      { text: '回到本页点「编辑」填写并启用' },
    ],
    scopes: ['openid', 'email', 'profile'],
    notes: [
      '测试模式下只有 100 个测试用户；正式对外需要在 OAuth consent screen 发布应用。',
      '生产环境回调地址必须 HTTPS（localhost 例外）。',
      '不需要申请「项目配额提升」——那是给 API 调用量用的，与登录无关。',
    ],
  },
  {
    key: 'lark',
    title: '飞书',
    entry: { label: '飞书开放平台 → 开发者后台', url: 'https://open.feishu.cn/app' },
    steps: [
      { text: '创建企业自建应用', url: 'https://open.feishu.cn/app' },
      { text: '进入应用详情 → 添加应用能力 → 网页应用（从应用列表进入）' },
      {
        text: '安全设置 → 重定向 URL 填右侧「回调地址」（本地用 127.0.0.1 时，THIRD_PARTY_REDIRECT_BASE_URL 也要用 127.0.0.1）',
      },
      {
        text: '权限管理 → 开通 contact:user.email:readonly（拿邮箱）与 contact:user.employee_id:readonly',
      },
      {
        text: '凭证与基础信息 → 复制 App ID（即 Client ID）与 App Secret（即 Client Secret）',
      },
      { text: '回到本页点「编辑」填写并启用' },
    ],
    scopes: ['contact:user.email:readonly', 'contact:user.employee_id:readonly'],
    notes: [
      '飞书可能不返回邮箱；前台会自动引导用户补邮箱，管理员绑定不依赖邮箱。',
      'App Secret 只在创建时显示一次，请立即填入本页（加密存储、只写不回显）。',
    ],
  },
]
