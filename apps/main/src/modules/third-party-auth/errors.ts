import { AppErrorCodes } from '@repo/shared'
import { AppError } from '@repo/kits'

/** 平台不存在 / 未预置（1010） */
export class ThirdPartyPlatformNotFoundError extends AppError {
  readonly code = AppErrorCodes.ThirdPartyPlatformNotFound
  constructor(readonly key: string) {
    super(`Third-party platform not found: ${key}`)
  }
}

/** 平台已停用 / 未对当前身份类型开放（1011） */
export class ThirdPartyPlatformDisabledError extends AppError {
  readonly code = AppErrorCodes.ThirdPartyPlatformDisabled
  constructor(readonly key: string) {
    super(`Third-party platform disabled: ${key}`)
  }
}

/** state 缺失、过期或已消费（1012） */
export class ThirdPartyInvalidStateError extends AppError {
  readonly code = AppErrorCodes.ThirdPartyInvalidState
  constructor() {
    super('Invalid third-party state')
  }
}

/** 用户在平台侧拒绝授权（1013） */
export class ThirdPartyAccessDeniedError extends AppError {
  readonly code = AppErrorCodes.ThirdPartyAccessDenied
  constructor() {
    super('Third-party authorization denied')
  }
}

/** code 换 token 失败（1014） */
export class ThirdPartyTokenExchangeFailedError extends AppError {
  readonly code = AppErrorCodes.ThirdPartyTokenExchangeFailed
  constructor() {
    super('Third-party token exchange failed')
  }
}

/** 缺少 subject / 邮箱未验证 / 邮箱为空（1015） */
export class ThirdPartyProfileIncompleteError extends AppError {
  readonly code = AppErrorCodes.ThirdPartyProfileIncomplete
  constructor(reason?: string) {
    super(`第三方账号信息不完整${reason ? `：${reason}` : ''}`)
  }
}

/** 用户补充的邮箱已被注册，不能直接绑定（1020） */
export class ThirdPartyEmailTakenError extends AppError {
  readonly code = AppErrorCodes.ThirdPartyEmailTaken
  constructor(readonly email: string) {
    super(`邮箱已被注册，请先用该邮箱登录后在个人中心绑定第三方账号: ${email}`)
  }
}

/** 该平台身份已被其他账号绑定（1016） */
export class ThirdPartyAlreadyBoundError extends AppError {
  readonly code = AppErrorCodes.ThirdPartyAlreadyBound
  constructor(readonly key: string) {
    super(`Third-party identity already bound: ${key}`)
  }
}

/** 登录票据无效或过期（1017） */
export class ThirdPartyTicketInvalidError extends AppError {
  readonly code = AppErrorCodes.ThirdPartyTicketInvalid
  constructor() {
    super('Invalid third-party ticket')
  }
}

/** 管理员未绑定，需先密码登录后绑定（1018） */
export class ThirdPartyAdminNotBoundError extends AppError {
  readonly code = AppErrorCodes.ThirdPartyAdminNotBound
  constructor(readonly key: string) {
    super(`Admin not bound to third-party platform: ${key}`)
  }
}

/** 平台尚未配置 Client ID / Secret，或凭据加密未启用（1019） */
export class ThirdPartySecretMissingError extends AppError {
  readonly code = AppErrorCodes.ThirdPartySecretMissing
  constructor(reason?: string) {
    super(`Third-party secret missing${reason ? `: ${reason}` : ''}`)
  }
}

/** 解绑前至少保留一种登录方式（密码或其他第三方绑定） */
export class ThirdPartyLastLoginMethodError extends AppError {
  readonly code = AppErrorCodes.ThirdPartyLastLoginMethod
  constructor() {
    super('至少保留一种登录方式（密码或第三方绑定）')
  }
}

/** 同一账号的解绑操作正在处理中（1022） */
export class ThirdPartyOperationBusyError extends AppError {
  readonly code = AppErrorCodes.ThirdPartyOperationBusy
  constructor() {
    super('操作处理中，请稍后重试')
  }
}
