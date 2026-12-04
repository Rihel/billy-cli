import { createDict } from '../utils/dict.utils'

export const AppErrorCodes = createDict({
  EmailNotFound: {
    label: '邮箱不存在',
    value: 1000,
    http: 404,
  },
  EmailTaken: {
    label: '邮箱已经被注册',
    value: 1001,
    http: 409,
  },
  InvalidCredentials: {
    label: '邮箱或密码错误',
    value: 1002,
    http: 401,
  },
  InvalidResetToken: {
    label: '无效的重置令牌',
    value: 1003,
    http: 400,
  },
  ExpiredResetToken: {
    label: '重置令牌已过期',
    value: 1004,
    http: 400,
  },
  TokenInvalid: {
    label: 'Token 无效或已过期',
    value: 1005,
    http: 401,
  },
  Unauthorized: {
    label: '请先登录',
    value: 1006,
    http: 401,
  },
  InvalidOldPassword: {
    label: '旧密码错误',
    value: 1008,
    http: 400,
  },
  PasswordUnchanged: {
    label: '新密码不能与旧密码相同',
    value: 1009,
    http: 400,
  },
  Forbidden: {
    label: '权限不足',
    value: 1007,
    http: 403,
  },
  ThirdPartyPlatformNotFound: {
    label: '第三方登录平台不存在',
    value: 1010,
    http: 404,
  },
  ThirdPartyPlatformDisabled: {
    label: '第三方登录平台已停用',
    value: 1011,
    http: 403,
  },
  ThirdPartyInvalidState: {
    label: '授权状态已失效，请重新发起登录',
    value: 1012,
    http: 400,
  },
  ThirdPartyAccessDenied: {
    label: '第三方授权被拒绝',
    value: 1013,
    http: 400,
  },
  ThirdPartyTokenExchangeFailed: {
    label: '第三方授权换取令牌失败',
    value: 1014,
    http: 502,
  },
  ThirdPartyProfileIncomplete: {
    label: '第三方账号信息不完整，无法登录',
    value: 1015,
    http: 422,
  },
  ThirdPartyAlreadyBound: {
    label: '该第三方账号已被其他账号绑定',
    value: 1016,
    http: 409,
  },
  ThirdPartyTicketInvalid: {
    label: '登录票据无效或已过期，请重新登录',
    value: 1017,
    http: 400,
  },
  ThirdPartyAdminNotBound: {
    label: '该第三方账号未绑定管理员，请先用密码登录后在个人中心绑定',
    value: 1018,
    http: 403,
  },
  ThirdPartySecretMissing: {
    label: '该平台尚未配置 Client ID 或 Client Secret',
    value: 1019,
    http: 400,
  },
  ThirdPartyEmailTaken: {
    label: '该邮箱已注册，请先用该邮箱登录后在个人中心绑定第三方账号',
    value: 1020,
    http: 409,
  },
  ThirdPartyLastLoginMethod: {
    label: '至少保留一种登录方式（密码或绑定其他第三方账号）',
    value: 1021,
    http: 400,
  },
  ThirdPartyOperationBusy: {
    label: '操作处理中，请稍后重试',
    value: 1022,
    http: 409,
  },
  UserNotFound: {
    label: '用户不存在',
    value: 2001,
    http: 404,
  },
  AdminNotFound: {
    label: '管理员不存在',
    value: 2002,
    http: 404,
  },
  AdminEmailTaken: {
    label: '管理员邮箱已被使用',
    value: 2003,
    http: 409,
  },
  AdminDisabled: {
    label: '管理员已被禁用',
    value: 2004,
    http: 403,
  },
  InvalidAdminCredentials: {
    label: '邮箱或密码错误',
    value: 2005,
    http: 401,
  },
  CannotRemoveSelf: {
    label: '不能删除当前登录账号',
    value: 2006,
    http: 400,
  },
  AdminTypeForbidden: {
    label: '只有超级管理员可以调整管理员类型',
    value: 2008,
    http: 403,
  },
  LastGodAdminRequired: {
    label: '至少需要保留一个超级管理员',
    value: 2009,
    http: 400,
  },
  UserDisabled: {
    label: '用户已被禁用',
    value: 2007,
    http: 403,
  },
  AlertRuleNotFound: {
    label: '告警规则不存在',
    value: 3101,
    http: 404,
  },
  AlertRuleNameTaken: {
    label: '告警规则名称已存在',
    value: 3102,
    http: 409,
  },
  MonitorRuleNotFound: {
    label: '监控规则不存在',
    value: 3103,
    http: 404,
  },
  MonitorRuleConfigInvalid: {
    label: '监控规则配置非法',
    value: 3104,
    http: 400,
  },
  MonitorMetricNotFound: {
    label: '监控指标不存在',
    value: 3105,
    http: 404,
  },
  MonitorAlertNotFound: {
    label: '告警记录不存在',
    value: 3106,
    http: 404,
  },
  StorageKeyInvalid: {
    label: '文件 key 非法',
    value: 3201,
    http: 400,
  },
  StorageKeyForbidden: {
    label: '无权访问该文件',
    value: 3202,
    http: 403,
  },
  StorageAdminOnly: {
    label: '该存储操作仅限管理员',
    value: 3203,
    http: 403,
  },
  CredentialTemplateNotFound: {
    label: '该服务没有可用的凭据模板',
    value: 3401,
    http: 400,
  },
  CredentialInvalidInput: {
    label: '凭据字段不合法',
    value: 3402,
    http: 400,
  },
  CredentialNameTaken: {
    label: '同名凭据已存在',
    value: 3403,
    http: 409,
  },
  CredentialKeyNotConfigured: {
    label: '凭据加密密钥未配置，暂时无法保存凭据',
    value: 3404,
    http: 503,
  },
  CredentialNotFound: {
    label: '凭据不存在',
    value: 3405,
    http: 404,
  },
  CredentialRefreshRejected: {
    label: '凭据授权已失效，需要重新授权',
    value: 3406,
    http: 400,
  },
  WorkspaceDefaultUndeletable: {
    label: '默认工作区不能删除',
    value: 3602,
    http: 400,
  },
  WorkspaceNotFound: {
    label: '工作区不存在',
    value: 3603,
    http: 404,
  },
  WorkspaceHostRootInvalid: {
    label: '文件夹不可用：需要完整路径、已存在的文件夹，且位于允许的范围内',
    value: 3604,
    http: 400,
  },
  SkillQuotaExceeded: {
    label: '个人技能数量已达上限（50 个）',
    value: 3601,
    http: 400,
  },
  MarketItemNotFound: {
    label: '市场条目不存在',
    value: 3501,
    http: 404,
  },
  AgentUnavailable: {
    label: 'AI 能力未配置（缺少模型或密钥）',
    value: 3301,
    http: 503,
  },
  AgentFailed: {
    label: 'AI 回复失败，请稍后再试',
    value: 3302,
    http: 502,
  },
  AgentNotFound: {
    label: '指定的 AI 助手不存在',
    value: 3303,
    http: 404,
  },
  ConversationNotFound: {
    // 刻意不区分「不存在」与「不是你的」：避免被用来探测他人会话
    label: '会话不存在或无权访问',
    value: 3304,
    http: 404,
  },
  RunNotFound: {
    label: '运行记录不存在',
    value: 3305,
    http: 404,
  },
  ConversationBusy: {
    label: '该会话已有正在进行的对话，请稍候',
    value: 3306,
    http: 409,
  },
  ContextTooLong: {
    label: '上下文过长，请开启新会话或精简问题',
    value: 3307,
    http: 400,
  },
  ProviderAuthFailed: {
    label: '模型鉴权失败，请检查服务端模型配置',
    value: 3308,
    http: 502,
  },
  ProviderRateLimited: {
    label: '模型服务繁忙，请稍后再试',
    value: 3309,
    http: 429,
  },
  RunTimeout: {
    label: '本次对话超时，请重试',
    value: 3310,
    http: 504,
  },
  ChatAttachmentFailed: {
    label: '附件读取失败，请重新上传后再发',
    value: 3311,
    http: 400,
  },
  RunNotSuspended: {
    label: '这一轮没有在等待回答，无法续跑',
    value: 3313,
    http: 409,
  },
  ModelCapabilityMismatch: {
    label: '当前模型读不了这个附件，请换一个支持图片 / 文件的模型或去掉附件',
    value: 3312,
    http: 400,
  },
  ModelNoResponse: {
    label: '模型长时间没有响应，请重试或换个模型',
    value: 3314,
    http: 504,
  },
  MemoryNotFound: {
    // 与 3304 同口径：不区分「不存在」与「不是你的」，避免被用来探测他人记忆
    label: '记忆不存在或无权访问',
    value: 3315,
    http: 404,
  },
  MemoryLimitExceeded: {
    label: '记忆条数已达上限，请先在后台清理',
    value: 3316,
    http: 400,
  },
  MemoryContentInvalid: {
    label: '记忆内容不合法',
    value: 3317,
    http: 400,
  },
  ProviderNotFound: {
    label: '模型供应商不存在',
    value: 3401,
    http: 404,
  },
  ModelNotFound: {
    label: '模型不存在',
    value: 3402,
    http: 404,
  },
  ModelSyncFailed: {
    label: '拉取模型明细失败',
    value: 3403,
    http: 502,
  },
  ProviderDisabled: {
    label: '该模型供应商已禁用',
    value: 3404,
    http: 409,
  },
  ProviderKeyUnavailable: {
    label: '模型供应商未配置密钥，请先在后台「模型管理」补上',
    value: 3405,
    http: 409,
  },
  ModelNotConfigured: {
    label: '还没有配置可用的模型，请先在后台「模型管理」添加',
    value: 3406,
    http: 409,
  },
  ToolNotRegistered: {
    label: '工具不存在或未注册',
    value: 3407,
    http: 404,
  },
  ToolConfigInvalid: {
    label: '工具配置不合法',
    value: 3408,
    http: 400,
  },
  SkillNotFound: {
    label: '技能不存在',
    value: 3412,
    http: 404,
  },
  SkillInvalid: {
    label: '技能内容不合法',
    value: 3413,
    http: 400,
  },
  SkillKeyConflict: {
    label: '技能名称已被占用',
    value: 3414,
    http: 409,
  },
  SkillFileInvalid: {
    label: '技能文件不合法',
    value: 3415,
    http: 400,
  },
  SkillImportFailed: {
    label: '技能导入失败',
    value: 3416,
    http: 400,
  },
  SkillVersionConflict: {
    label: '技能已被其他人修改，请刷新后重试',
    value: 3417,
    http: 409,
  },
  SkillMaterializeFailed: {
    label: '技能已入库，但写入技能目录失败，请重试（重启会自动修复）',
    value: 3418,
    http: 500,
  },
  ShareLinkInvalid: {
    label: '分享链接无效或已过期',
    value: 3419,
    http: 404,
  },
  ShareForbidden: {
    label: '无权操作该分享',
    value: 3421,
    http: 403,
  },
  ShareFileNotFound: {
    label: '文件不存在或已删除',
    value: 3422,
    http: 404,
  },
  ShareExpiryInvalid: {
    label: '过期时间必须晚于当前时间',
    value: 3423,
    http: 400,
  },
  FileNotFound: {
    label: '文件不存在或已删除',
    value: 3424,
    http: 404,
  },
  FileNotPreviewable: {
    label: '该文件不支持预览',
    value: 3425,
    http: 400,
  },
  FileInvalidInput: {
    label: '文件参数不合法',
    value: 3426,
    http: 400,
  },
  FileWorkspaceUnavailable: {
    label: '工作区暂不可用',
    value: 3427,
    http: 503,
  },
  FileForbidden: {
    label: '无权访问该文件',
    value: 3428,
    http: 403,
  },
  InvalidInput: {
    label: '参数校验失败',
    value: 4001,
    http: 400,
  },
  RateLimited: {
    label: '请求过于频繁，请稍后再试',
    value: 4002,
    http: 429,
  },
  Internal: {
    label: '系统错误',
    value: 5001,
    http: 500,
  },
  NotReady: {
    label: '服务未就绪',
    value: 5002,
    http: 503,
  },
})
