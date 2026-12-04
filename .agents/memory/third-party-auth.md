# 第三方授权登录（OAuth 2.0）

**查证：必核**（路径 / 表名 / 配置在 2026-12-04 核对）

- **落点**：main 编排（`apps/main/src/modules/third-party-auth/`）+ web / admin 收尾；
  设计 `docs/design/third-party-auth.md`。
- **依赖**：`openid-client@^6.9.1`（OAuth 2 / OIDC 客户端；只做协议层，不接管会话）。
  `arctic` 已在 npm 标记 deprecated，不选；`passport` 与现有 JWT + Redis 会话重叠，不选。
- **平台**：固定内置 GitHub / Google / 飞书；迁移 `1795500000000-AddThirdPartyAuth` 预置三行
  （默认停用、无凭据），后台只改凭据 / 支持范围 / 启停 / 排序。
- **两张表**：`third_party_platforms`（`client_secret` 信封加密，AAD = `third-party:{id}:{key}`）、
  `third_party_identities`（`identity_type` 隔离 user / admin，双唯一约束；同一 subject 可同时绑两侧）。
- **流程**：`/auth/third-party/:key/authorize` → 平台 → `/callback`（main 换 token、建号/绑定、
  签发 JWT + Redis 会话）→ 一次性 ticket（Redis 60s）→ 前端 `/auth/third-party/finish`
  调 `/exchange` 换 token 并写 cookie + localStorage。
- **账号策略**：前台「已验证邮箱自动绑定，否则建号」；管理员**只允许绑定既有账号**（1018），
  不自动建号、不按邮箱合并。`users` / `admins` 的 `password` 已改为可空。
- **配置**：`THIRD_PARTY_REDIRECT_BASE_URL`（main 对外地址，拼平台回调）、`ADMIN_URL`（后台回跳）、
  `WEB_URL`（前台回跳）；secret 复用 `PERSONAL_CREDENTIAL_KEYS` 信封加密，未配置时后台保存报 1019。
- **错误码**：1010–1019（见 `app-error-code.dict.ts`）。
- **后台**：系统设置 → 三方登录（`GodAdminGuard`）；`/third-party/platform/list|update`，
  secret 只写不读回。

## 核对命令

```bash
grep -n "openid-client" apps/main/package.json
psql "$DB_URL" -c "select key,status,supports_user,supports_admin from third_party_platforms order by sort"
grep -n "ThirdPartyAuthModule" apps/main/src/root.module.ts
```

## 失效信号

平台改为可自由新增 / 改用别的 OAuth 库 / 回调改到 Next BFF / 管理员允许自动建号时，
本卡与设计文档需一起重写。
