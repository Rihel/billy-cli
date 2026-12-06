# 第三方授权登录（OAuth 2.0）

> 目标：前台用户（`apps/web`）与后台管理员（`apps/admin`）都能用第三方账号授权登录；
> 平台、凭据、启停、支持范围由后台「系统设置 → 三方登录」统一管理；
> 登录成功后仍由现有 `AuthService` / `AdminService` 签发本系统 JWT 与会话，
> 不引入第二套认证体系。

## 1. 现状与约束

| 项 | 现状 |
| --- | --- |
| 前台体系 | `users` 表 + `AuthService`（`/auth/*`）+ `UserAuthGuard`，JWT + Redis 会话 |
| 后台体系 | `admins` 表 + `AdminService`（`/admin/*`）+ `AdminAuthGuard`，同一套签发但类型隔离 |
| 登录方式 | 仅邮箱 + 密码；另有找回 / 重置 / 修改密码 |
| 第三方登录 | 无任何实现（飞书 OAuth 刷新属于 AI 工作区凭据，不是登录） |
| 密码字段 | `users.password` / `admins.password` 均为 `NOT NULL` |
| 凭据加密 | `packages/kits` 已有信封加密（AES-256-GCM，`EnvelopeCipher` + keyring）可复用 |
| OAuth 依赖 | 仓库当前没有 OAuth 客户端库 |

**约束**

1. 前台与后台双体系必须继续隔离：token 类型、守卫、SDK 段都不混用。
2. 第三方账号没有密码：`password` 需改为可空，密码登录路径要给出明确提示。
3. 第三方 `clientSecret` 是服务端机密：只写不读回、入库加密、日志脱敏。
4. 管理员账号是特权身份：**第三方登录不自动创建管理员**，只允许绑定既有管理员。
5. 平台范围固定为内置三家：**GitHub / Google / 飞书（Lark）**；后台只做启停、填凭据、配支持范围，不提供自由新增平台。

## 2. 依赖选型

采用 **`openid-client@^6.9.1`**（panva 维护）实现 OAuth 2.0 授权码流程。

| 候选 | 结论 | 原因 |
| --- | --- | --- |
| `openid-client` v6 | **选用** | OAuth 2 / OIDC 标准客户端；只做协议层，不接管会话；支持手动构造 `Configuration`，可覆盖 GitHub / 飞书这类非 OIDC 平台；ESM，Node ≥ 20 |
| `arctic` | 不选 | npm 上已标记 deprecated（v3.7.0），不适合新代码 |
| `passport` + 策略 | 不选 | 自带中间件 / 策略 / 会话生命周期，与现有 JWT + Redis 会话重叠，集成面反而更大 |
| 手写 `fetch` 换 token | 不选 | 重复实现 state / PKCE / 错误归一，正是引入第三方库要避免的部分 |

**边界**：`openid-client` 负责授权 URL 构造、state / PKCE 校验、code 换 token；各平台
`userinfo`（GitHub `/user`、Google userinfo、飞书 `/user_info`）由适配器用普通 HTTP 调用并按统一结构规范化。
平台端点通过 `new client.Configuration(serverMetadata, clientId, clientSecret)` 手动配置，
三家使用同一套代码路径（不依赖 OIDC discovery）。

## 3. 总体设计

```
apps/web 登录页 ──① 平台列表──▶ POST /auth/third-party/platforms
     │
     └─② 跳转 ─▶ GET /auth/third-party/:key/authorize  ──302──▶ 第三方授权页
                                                                    │
apps/web /auth/third-party/finish ◀──302?ticket── GET /auth/third-party/:key/callback
     │                                                              │
     └─③ 换登录态──▶ POST /auth/third-party/exchange ──▶ 本系统 JWT + Redis 会话
```

- 授权与回调都在 **main（9989）** 完成，`clientSecret` 不经过浏览器与 Next 服务端。
- 回调成功后 main 只签发**一次性 ticket**（Redis，60s），302 回前端；
  前端用 Server Action 调 `exchange` 换正式 token，随后按现有流程写 httpOnly cookie + localStorage。
- 后台（admin）流程完全对称，仅路径前缀、身份类型与前端落点不同。

## 4. 数据模型

### 4.1 `third_party_platforms`（平台配置，预置 3 行）

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | varchar(20) PK | `BaseEntity` |
| `key` | varchar(32) unique | `github` / `google` / `lark`，与适配器标识一致 |
| `name` | varchar(64) | 展示名 |
| `provider` | varchar(32) | 适配器标识，当前与 `key` 相同 |
| `client_id` | text | 平台分配的 Client ID |
| `client_secret` | text | **信封密文**（AAD = `third-party:{id}:{key}`），未配置为 `NULL` |
| `supports_user` | boolean | 前台用户可用 |
| `supports_admin` | boolean | 后台管理员可用 |
| `status` | varchar(20) | `enabled` / `disabled` |
| `sort` | int | 登录页展示顺序 |
| 审计列 | | `created_at` / `updated_at` / `deleted_at` |

- 迁移插入三行，`status` 默认 `disabled`、`client_id` / `client_secret` 为空；运维在后台填凭据并启用。
- **不提供新增 / 删除接口**：平台集合由代码与迁移决定，避免运营误删导致身份绑定悬空。
- `scopes` 不落库：由适配器内置，避免后台改错 scope 导致 userinfo 缺字段。

### 4.2 `third_party_identities`（第三方身份绑定）

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | varchar(20) PK | `BaseEntity` |
| `platform_id` | varchar(20) | 逻辑关联平台，**不建外键**（仓库既有惯例） |
| `identity_type` | varchar(10) | `user` / `admin` |
| `owner_id` | varchar(20) | `users.id` 或 `admins.id`，按 `identity_type` 解释 |
| `subject` | varchar(191) | 平台侧唯一标识：GitHub `id`、Google `sub`、飞书 `open_id` |
| `email` | text | 绑定时快照，便于排障 |
| `nickname` | text | 快照 |
| `avatar` | text | 快照 |
| 审计列 | | 同上 |

索引（部分唯一，`WHERE deleted_at IS NULL`）：

- `uk_third_party_identity`：`(platform_id, identity_type, subject)` —— 一个平台身份只对应一个账号；
- `uk_third_party_owner`：`(platform_id, identity_type, owner_id)` —— 一个账号在同一平台只绑一个身份。

### 4.3 `users` / `admins` 字段调整

- `password` 改为可空：第三方注册的用户 / 管理员没有密码。
- 密码登录遇到空密码时返回明确提示（复用 `InvalidCredentials`，文案归一为「邮箱或密码错误」，
  不额外暴露「该账号是第三方账号」，避免账号枚举）。
- `UserRepository.toUser` 已剔除 `password`，无需改动出参。

## 5. OAuth 流程

### 5.1 授权发起

`GET /auth/third-party/:key/authorize?redirect=<站内相对路径>`

1. 校验平台存在、`status = enabled`、`supports_user = true`；
2. 生成 `state`（随机）与 PKCE `code_verifier`；
3. `state` 写入 Redis：`{ platformKey, identityType, intent, ownerId?, redirect, codeVerifier }`，TTL 10 分钟；
4. 302 到平台授权页（`openid-client` 的 `buildAuthorizationUrl`）。
5. `intent` 取值：`login`（默认）/ `bind`（已登录用户绑定，需带当前身份 `ownerId`）。

### 5.2 回调

`GET /auth/third-party/:key/callback?code=&state=`

> **回调地址前后台共用**：多数平台只能登记一个回调 URL（GitHub OAuth App 就是单值），
> 因此不按前台 / 后台拆两个路径；身份类型从 state 读取，回调后再按它签发并 302 回对应前端
> （web 或 admin）。

1. 读取并**原子消费** `state`；不存在 / 过期 → `1005 ThirdPartyInvalidState`；
2. 平台返回 `error`（用户拒绝授权）→ `1006 ThirdPartyAccessDenied`；
3. `openid-client` 的 `authorizationCodeGrant` 完成 code 换 token（含 `state` 与 PKCE 校验）；
4. 适配器拉 userinfo 并规范化：

```ts
type ThirdPartyProfile = {
  subject: string        // 平台侧唯一 id
  email: string | null
  emailVerified: boolean
  name: string | null
  avatar: string | null
}
```

5. 按 `intent` 分派：
   - `bind`：写入绑定关系（校验该平台身份未被其他账号占用），回前端结果页；
   - `login`：查绑定 → 有则登录；无则按第 7 节策略建号 / 绑定 → 登录。

### 5.3 换登录态

回调成功不直接回 token，而是：

1. 生成短时 `ticket`（随机），写 Redis `{ token, identityType }`，TTL 60 秒；
   兑换时用 Redis `GETDEL` **原子消费**，同一张票只能换一次；前端 finish 页对同一
   ticket 的请求做去重（React 开发模式 StrictMode 会重复执行 effect），刷新收尾页会因
   票据已消费而提示重新登录 —— 不保留可在 TTL 内重放的窗口；
2. 302 到 `{WEB_URL}/auth/third-party/finish?ticket=<ticket>`（管理员回 `{ADMIN_URL}/auth/third-party/finish?ticket=...`）；
3. 前端调用 `POST /auth/third-party/exchange { ticket }`（管理员为 `/admin/third-party/exchange`）；
4. 服务端消费 ticket，返回 `{ token, user }` / `{ token, admin }`；
5. 前端复用现有登录收尾：Server Action 写 httpOnly cookie，客户端写 localStorage，然后跳转。

**为什么不直接把 token 放 URL**：token 会进入浏览器历史、Referer、日志；短时 ticket 让 URL 中只有 60 秒有效、用过即废的随机值。

## 6. 平台适配器

统一接口（`apps/main/src/modules/third-party-auth/adapters/`）：

```ts
interface ThirdPartyAdapter {
  key: 'github' | 'google' | 'lark'
  name: string
  scopes: string[]
  supportsPkce: boolean
  createConfiguration(input: { clientId: string; clientSecret: string }): client.Configuration
  fetchProfile(accessToken: string): Promise<ThirdPartyProfile>
}
```

| 平台 | 授权端点 | Token 端点 | Userinfo | 备注 |
| --- | --- | --- | --- | --- |
| GitHub | `https://github.com/login/oauth/authorize` | `https://github.com/login/oauth/access_token` | `GET https://api.github.com/user` + `/user/emails` | scope `read:user user:email`；OAuth App 不支持 PKCE；邮箱取 primary + verified |
| Google | discovery（`https://accounts.google.com`）或手动端点 | 同上 | OIDC userinfo | scope `openid email profile`；`email_verified` 必须为 true |
| 飞书 | `https://accounts.feishu.cn/open-apis/authen/v1/authorize` | `https://open.feishu.cn/open-apis/authen/v2/oauth/token` | `GET https://open.feishu.cn/open-apis/authen/v1/user_info` | scope 至少 `contact:user.email:readonly`；`sub` 取 `open_id`；邮箱可能为空 |

- 三家 token 交换统一由 `openid-client` 完成；userinfo 因返回结构不同，由适配器各自取字段并归一化。
- 飞书 token 端点与现有 `apps/main/src/modules/ai-admin/credential/lark-oauth.refresh.ts` 使用同一官方地址，配置口径一致。
- `supportsPkce = false` 的平台（GitHub）不生成 PKCE 参数，但 `state` 始终保留。

## 7. 账号绑定与建号策略

**前台用户（`identity_type = user`）**

1. 已存在 `(platform, subject)` 绑定 → 取绑定账号，校验 `status = enabled`，直接登录；
2. 无绑定：
   - `email` 为空或 `emailVerified = false` → 前台进入**补邮箱流程**：回调签发一张
     `needEmail` 票据（Redis 10 分钟，`GETDEL` 原子消费），302 到 finish 页让用户自己填邮箱；
     用户提交后，邮箱未注册则建号并登录，邮箱已注册则拒绝（`1020`，提示先去登录后绑定）
     —— **不自动绑定已有账号**，否则填别人的邮箱就能接管账号；若建号后身份绑定失败，
     回滚刚建的用户，不留下没有登录方式的孤立账号；
   - `email` 已验证且命中现有 `users.email` → 自动绑定并登录；
   - 未命中 → 自动建号（`password = NULL`，`realName` / `avatar` 取平台快照），建立绑定并登录；
     若身份绑定失败（并发下别人先绑了同一 subject），回滚刚建的用户，不留下孤立账号；
3. 同一邮箱已有账号但已被禁用 → `2007 UserDisabled`。

**后台管理员（`identity_type = admin`）**

1. 已存在绑定 → 校验 `status`，登录；
2. 无绑定 → **一律拒绝**（`1013 ThirdPartyAdminNotBound`），提示「请先用邮箱密码登录，在个人中心绑定第三方账号」。
   管理员是特权身份，不做第三方自动建号，也不按邮箱自动合并。

**绑定 / 解绑入口**

- web `/account`：展示已绑定平台，支持解绑；解绑前校验「至少保留一种登录方式」（有密码或仍有其他绑定）。
- admin `/main/user-center`：同样展示与解绑，是管理员启用第三方登录的前置步骤。
- 绑定发起：已登录状态下由 Server Action 请求 `POST /auth/third-party/bind/authorize`（或 admin 对应接口），
  后端生成 `intent = bind` 的授权 URL 返回给前端跳转，回调写绑定后回绑定列表。

## 8. 接口清单

> **GET 例外说明**：仓库约定业务路由一律 `POST`（`ops` 探针除外）。OAuth 的授权入口与回调是
> **浏览器 302 跳转**，协议上只能是 `GET`，属于规范允许的显式例外；这类路由不承载业务 JSON 入参，
> 只做校验与重定向，且全部挂限流。

### 8.1 前台（公开，登录前）

| 路由 | 鉴权 | 说明 |
| --- | --- | --- |
| `POST /auth/third-party/platforms` | 公开 + 限流 | 返回 `supports_user && enabled` 的平台 `[{ key, name }]` |
| `GET /auth/third-party/:key/authorize` | 公开 + 限流 | 302 到平台授权页 |
| `GET /auth/third-party/:key/callback` | 公开 + 限流 | 处理回调，302 回前端 finish 页 |
| `POST /auth/third-party/exchange` | 公开 + 限流 | ticket 换 `{ token, user }` |
| `POST /auth/third-party/complete-email` | 公开 + 限流 | 第三方账号没有邮箱时，用户补邮箱后建号并返回 `{ token, user }` |

### 8.2 前台（已登录绑定）

| 路由 | 鉴权 | 说明 |
| --- | --- | --- |
| `POST /auth/third-party/bind/authorize` | `UserAuthGuard` | 返回 `intent=bind` 的授权 URL |
| `POST /auth/third-party/bind/list` | `UserAuthGuard` | 当前用户已绑定平台 |
| `POST /auth/third-party/bind/remove` | `UserAuthGuard` | 解绑（幂等） |

### 8.3 后台（公开，登录前）

| 路由 | 鉴权 | 说明 |
| --- | --- | --- |
| `POST /admin/third-party/platforms` | 公开 + 限流 | 返回 `supports_admin && enabled` 的平台 |
| `GET /admin/third-party/:key/authorize` | 公开 + 限流 | 302 到平台授权页（回调地址与前台共用） |
| `POST /admin/third-party/exchange` | 公开 + 限流 | ticket 换 `{ token, admin }` |

### 8.4 后台管理（平台配置为超管；绑定解绑为任意已登录管理员）

| 路由 | 鉴权 | 说明 |
| --- | --- | --- |
| `POST /third-party/platform/list` | `AdminAuthGuard` + `GodAdminGuard` | 平台配置列表（含 `hasSecret`，不返回 secret） |
| `POST /third-party/platform/update` | 同上 | 更新 `clientId` / `clientSecret` / `supportsUser` / `supportsAdmin` / `status` / `sort` |
| `POST /third-party/admin/bind/authorize` | `AdminAuthGuard` | 管理员个人中心发起绑定，返回 `intent=bind` 的授权 URL |
| `POST /third-party/admin/bind/list` | `AdminAuthGuard` | 当前管理员已绑定平台 |
| `POST /third-party/admin/bind/remove` | `AdminAuthGuard` | 管理员解绑（幂等） |

- 管理接口不返回 secret，也不返回密文；只返回 `hasSecret: boolean`。
- `update` 中 `clientSecret` 为空表示「保持不变」，非空表示覆盖写入（信封加密）。
- `scopes`、`provider`、`key` 不可改。

## 9. 后台管理页

落点：`apps/admin/src/app/(app)/main/system/third-party/page.tsx`，菜单挂在「系统设置」组（`godOnly`）。

- 列表：平台名称、启用状态、支持前台 / 支持后台、Client ID（脱敏）、Secret 是否已配置、回调地址（可复制）、更新时间。
- 编辑弹窗：Client ID、Client Secret（密码框，占位「已配置，留空不修改」）、支持前台、支持后台、启用、排序。
- 校验：启用前必须已填 Client ID 与 Secret；否则禁止保存并提示。
- 回调地址由后端按 `THIRD_PARTY_REDIRECT_BASE_URL` 拼出，页面只展示与复制，避免运维手抄出错。

## 10. 安全设计

| 风险 | 处理 |
| --- | --- |
| CSRF / 授权码注入 | `state` 随机、一次性、Redis 存储、TTL 10 分钟；`openid-client` 校验 state |
| 授权码拦截 | 支持 PKCE 的平台强制 S256；GitHub OAuth App 不支持，靠 state + 服务端换 token 兜底 |
| token 泄露到 URL | 回调只回短时 ticket（60s，`GETDEL` 原子消费，只能兑换一次），token 不出服务端直到 exchange |
| 票据重放 | 服务端 `GETDEL` 原子消费；前端 finish 页对同一 ticket 请求去重；刷新收尾页需重新登录 |
| 并发绑定 | 唯一索引冲突后重查并校验 `ownerId`：属于他人时明确报「已被绑定」，不把两边都当成功 |
| 并发解绑 | 外层 `RedisLockService.withLock`（看门狗续期）只做争用控制；正确性边界在数据库事务 + owner 行锁（`findByIdForUpdate`），「至少保留一种登录方式」的校验与删除在同一事务内 |
| 日志泄露 | 请求日志对 `ticket` / `code` / `state` 做脱敏，不落一次性凭证 |
| secret 泄露 | 信封加密入库；只写不读回；日志与异常消息不含 secret / 明文 token |
| 账号枚举 | 密码登录、找回密码、第三方报错文案统一，不区分「账号是否存在」 |
| 管理员特权提权 | 管理员第三方登录仅允许绑定既有账号，不自动建号、不按邮箱合并 |
| 暴力 / 刷接口 | 授权、回调、exchange、平台列表均挂 `RateLimitGuard` |
| 绑定冲突 | `(platform, identity_type, subject)` 与 `(platform, identity_type, owner_id)` 双唯一约束 |
| 解绑锁死 | 解绑前校验至少保留一种登录方式（密码或其他绑定） |

## 11. 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `THIRD_PARTY_REDIRECT_BASE_URL` | `http://localhost:9989` | main 对外可访问地址，用于拼**统一的**平台回调地址 `{base}/auth/third-party/{key}/callback` |
| `ADMIN_URL` | `http://localhost:9845` | 管理员登录回调后 302 的前端地址 |
| `WEB_URL` | 已有 | 前台回调后 302 的地址 |
| `PERSONAL_CREDENTIAL_KEYS` | 无 | 信封加密主密钥；**未配置则无法保存 clientSecret**，后台保存时明确报错 |

- `THIRD_PARTY_REDIRECT_BASE_URL` 与 `ADMIN_URL` 进入 main 的 `server` 配置分片，按现有「惰性取配置」规则注入。
- 首次启用前，需在各平台注册应用并回填回调地址；平台侧的 scope 按第 6 节配置。

## 12. 错误码

新增 `1xxx` 认证段（现有已用至 `1009`）：

| 码 | 名称 | HTTP | 场景 |
| --- | --- | --- | --- |
| 1010 | `ThirdPartyPlatformNotFound` | 404 | 平台不存在或未预置 |
| 1011 | `ThirdPartyPlatformDisabled` | 403 | 平台已停用 / 未开启对应身份类型 |
| 1012 | `ThirdPartyInvalidState` | 400 | state 缺失、过期或已消费 |
| 1013 | `ThirdPartyAccessDenied` | 400 | 用户在平台侧拒绝授权 |
| 1014 | `ThirdPartyTokenExchangeFailed` | 502 | code 换 token 失败 |
| 1015 | `ThirdPartyProfileIncomplete` | 422 | 缺少 subject / 邮箱未验证 / 邮箱为空 |
| 1016 | `ThirdPartyAlreadyBound` | 409 | 该平台身份已被其他账号绑定 |
| 1017 | `ThirdPartyTicketInvalid` | 400 | 登录票据无效或过期 |
| 1018 | `ThirdPartyAdminNotBound` | 403 | 管理员未绑定，需先密码登录后绑定 |
| 1019 | `ThirdPartySecretMissing` | 400 | 后台启用平台时未配置 secret |

## 13. 落点清单

| 层 | 落点 |
| --- | --- |
| 实体 / 迁移 | `packages/db/src/entities/third-party-platform-entity.ts`、`third-party-identity-entity.ts`、`entities/index.ts`、`migrations/` |
| 共享 schema / 字典 | `packages/shared/src/schema/third-party.schema.ts`、`dicts/app-error-code.dict.ts` |
| 后端模块 | `apps/main/src/modules/third-party-auth/`（controller / service / repository / adapters / errors） |
| 认证服务 | `AuthService.issueSession(sub)`、`AdminService.issueSession(sub)` 抽出复用；`password` 可空后的登录分支 |
| 管理模块注册 | `apps/main/src/root.module.ts` |
| SDK | `packages/sdk/src/app-clients.ts`：`client.auth.thirdParty.*`、`client.admin.thirdParty.*` |
| admin 页面 | `apps/admin/src/app/(app)/main/system/third-party/page.tsx`、`components/AppMenu.tsx`、`actions/third-party.actions.ts`、登录页与 finish 页 |
| web 页面 | 登录页第三方入口、`auth/third-party/finish`、`account` 绑定区、`actions/auth.actions.ts` |
| 依赖 | `apps/main/package.json` 增加 `openid-client@^6.9.1` |

## 14. 实施顺序

1. **P0 数据与配置**：两张表 + 迁移（预置三行）+ `password` 可空 + 错误码 + 配置分片。
2. **P0 后端主链路**：适配器（GitHub 先行）+ authorize / callback / exchange + 前台登录收尾。
3. **P0 前台入口**：web 登录页平台按钮 + finish 页。
4. **P1 后台**：admin 登录页 + finish 页；平台管理接口与页面（超管）。
5. **P1 绑定**：管理员个人中心绑定 / 解绑；web 账号页绑定 / 解绑。
6. **P2 收尾**：Google、飞书适配器补齐；审计日志；单测与验收。

## 15. 测试与验收

**单元测试**

- 适配器 profile 规范化（GitHub 邮箱筛选、Google `email_verified`、飞书 `open_id` / 空邮箱）；
- 账号策略：已绑定登录、已验证邮箱自动绑定、未验证邮箱拒绝、管理员未绑定拒绝、禁用账号拒绝；
- state / ticket 一次性消费与过期；
- 绑定唯一性冲突（同一平台身份重复绑定）；
- 并发边界（`apps/main/test/third-party-security.test.ts`）：身份冲突校验 `ownerId`、
  登录 / 补邮箱票据原子消费、建号失败回滚、解绑锁拿不到时报忙；
- 解绑边界（`apps/main/test/third-party-unbind.service.test.ts`）：仅剩一个绑定且无密码时拒绝、
  有密码或其他绑定时允许、解绑前先锁 owner 行。

**人工验收（界面交回用户）**

1. 后台「系统设置 → 三方登录」填入 GitHub 凭据并启用；前台登录页出现 GitHub 按钮；
2. 未注册用户点击 GitHub 登录 → 授权 → 自动建号并进入登录态；
3. 已用密码注册且邮箱一致的用户再次 GitHub 登录 → 自动绑定，不重复建号；
4. 后台管理员先用密码登录 → 个人中心绑定 GitHub → 退出后用 GitHub 登录成功；
5. 未绑定 GitHub 的管理员直接第三方登录 → 提示先密码登录后绑定；
6. 停用平台后登录页按钮消失；关闭「支持前台」后前台按钮消失、后台不受影响。

**无邮箱账号**

7. 飞书账号没有邮箱时，前台回调落到 finish 页会显示「补充邮箱」表单；
8. 填一个**未注册**的邮箱 → 建号并登录成功；
9. 填一个**已注册**的邮箱 → 提示「该邮箱已注册，请先用该邮箱登录后在个人中心绑定」（不自动绑定）。

## 16. 风险与开放问题

| 项 | 说明 |
| --- | --- |
| 飞书邮箱 scope | 飞书 `contact:user.email:readonly` 需要企业管理员在开放平台开通；未开通时邮箱为空，按 `1015` 拒绝建号 |
| GitHub 邮箱 | 私有邮箱用户必须授权 `user:email`，否则拿不到已验证邮箱；文案需提示重新授权 |
| Google 可达性 | 国内网络访问不稳定，属于平台侧限制，不影响其余平台 |
| GitHub 无 PKCE | OAuth App 不支持 PKCE，安全依赖 state + 服务端换 token；不因此改用 GitHub App |
| 管理员绑定前置 | 管理员第三方登录必须先密码登录绑定，是刻意设计，不是缺陷 |
| 平台扩展 | 当前固定三家；新增平台需代码 + 迁移，属于已接受的取舍 |
