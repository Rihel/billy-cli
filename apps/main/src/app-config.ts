import { z } from 'zod'
import {
  AppConfigFacade,
  CredentialCryptoConfigSchema,
  DbConfigSchema,
  envConfigLoader,
  JwtConfigSchema,
  KafkaConfigSchema,
  LarkConfigSchema,
  LoggerConfigSchema,
  NotifyConfigSchema,
  PasswordConfigSchema,
  RedisConfigSchema,
  StorageConfigSchema,
  WorkspaceConfigSchema,
} from '@repo/kits'
import { MonitorConfigSchema } from '@repo/monitor'

/**
 * 服务端应用配置 schema。
 *
 * 设计：**直接复用 kits 各模块的配置 schema** 组合成整份应用配置 ——
 * 单一事实源，一处校验 + 补默认值；落到各模块时只需 `ConfigService.get('<namespace>')`。
 * 不含 `db.entities`（类引用无法来自环境变量），由组合根在装配 `DbModule` 时补上。
 */
export const serverAppConfigSchema = z.object({
  /** 应用级业务配置（ServerConfig 命名空间） */
  server: z
    .object({
      /** HTTP 服务端口 */
      port: z.coerce.number().int().positive().default(9989),
      /** 用户体系开关：false 时关闭前台 / 后台两套鉴权，守卫直接放行 */
      authEnabled: z.boolean().default(true),
      /** 找回密码 token 有效期（分钟） */
      resetPasswordTokenTtlMinutes: z.coerce.number().int().positive().default(30),
      /**
       * 前台站点地址（web），用于拼找回密码的重置链接。
       *
       * 邮件里的链接必须能点开，所以这里要绝对地址；本地开发默认 web 的 dev 端口 `9840`
       * （见 `apps/web/package.json` 的 dev / start 脚本）。
       */
      appUrl: z.string().default('http://localhost:9840'),
      /**
       * 后台站点地址（admin），用于第三方登录回调后把浏览器送回 admin 的收尾页。
       *
       * 与 `appUrl` 分开：生产通常不同域，回调落点必须各自可访问。
       */
      adminUrl: z.string().default('http://localhost:9845'),
      /**
       * main 对外可访问地址，用于拼第三方平台的回调地址：
       * `{base}/auth/third-party/{key}/callback` 与 `/admin/third-party/...`。
       *
       * 本地默认 `http://localhost:9989`；生产填公网 API 域名（需与第三方平台登记的
       * 回调地址逐字一致）。
       */
      thirdPartyRedirectBaseUrl: z.string().default('http://localhost:9989'),
      /** 限流豁免白名单（精确 IP / IPv4 CIDR） */
      rateLimitWhitelist: z.array(z.string()).default([]),
      /** 是否信任代理转发头（x-forwarded-for） */
      rateLimitTrustProxy: z.boolean().default(false),
      /**
       * 空闲长连接保持时长（ms），映射到 Node `server.keepAliveTimeout`。
       *
       * 默认 75s 的来由：前置网关（如 Kong）的上游连接池默认
       * `upstream_keepalive_idle_timeout = 60s`，而它**不认**后端响应头里的
       * `Keep-Alive: timeout=N` 提示。若后端比网关先关空闲连接，网关就会在
       * 「它以为还能复用」的窗口里往一个正在关闭的 socket 发请求 →
       * 间歇性 502 / `upstream prematurely closed connection`（且后端日志无痕，
       * 因为请求根本没到应用）。故后端必须比网关的上游空闲超时**更长**。
       */
      keepAliveTimeoutMs: z.coerce.number().int().positive().default(75_000),
      /**
       * 收完请求头的最长等待（ms），映射到 Node `server.headersTimeout`。
       *
       * **必须大于 `keepAliveTimeoutMs`**：否则长连接在被复用的瞬间可能因等待
       * 请求头超时而被销毁。注意 Node 对「headersTimeout ≤ keepAliveTimeout」
       * **不报错、静默接受**（实测确认），所以这里用 superRefine 显式拦住。
       */
      headersTimeoutMs: z.coerce.number().int().positive().default(80_000),
      /**
       * 部署版本标识（构建 / 发布时注入，如 git sha、镜像 tag），默认 `dev`。
       *
       * 只用于运维核对：`GET /info` 暴露它，滚动更新后确认线上实际跑的是哪个构建
       * （否则「更新了却没生效」只能靠猜）。
       */
      appVersion: z.string().default('dev'),
      /**
       * 是否允许用 `GOD_ADMIN_EMAIL` / `GOD_ADMIN_PASSWORD` 做首个超管种子。
       *
       * 种子幂等且失败不阻塞启动：已存在超管就什么都不做；超管被删过则只告警不重建
       * （避免覆盖运维意图）。详见 `docs/design/workspace-cli-credentials.md` §6.10.1。
       */
      adminSeedFromEnv: z.boolean().default(true),
      /**
       * 优雅关闭的总期限（ms）：`SIGTERM` 后最多等这么久排空在途请求，超时强制退出。
       *
       * 关闭顺序（Nest `app.close()`）：`beforeApplicationShutdown`（SSE Hub 排空长连接）→
       * `httpServer.close()`（等在途请求自然结束）→ 各资源 `onApplicationShutdown`。
       * 默认 25s：**必须小于 k8s 的 `terminationGracePeriodSeconds` 减去 preStop 耗时**
       * （推荐 grace 60s + preStop 8s，25s 有充裕余量）。超时强制退出的意义是——
       * 与其卡死到被 SIGKILL（连一行原因都留不下），不如自己记录并退出。
       */
      shutdownTimeoutMs: z.coerce.number().int().positive().default(25_000),
    })
    .superRefine((value, ctx) => {
      if (value.headersTimeoutMs <= value.keepAliveTimeoutMs) {
        ctx.addIssue({
          code: 'custom',
          path: ['headersTimeoutMs'],
          message:
            `headersTimeoutMs(${value.headersTimeoutMs}) 必须大于 ` +
            `keepAliveTimeoutMs(${value.keepAliveTimeoutMs})，` +
            '否则长连接被复用时可能因等待请求头超时被销毁',
        })
      }
    }),
  db: DbConfigSchema,
  redis: RedisConfigSchema,
  jwt: JwtConfigSchema,
  password: PasswordConfigSchema,
  storage: StorageConfigSchema,
  logger: LoggerConfigSchema,
  notify: NotifyConfigSchema,
  /** 告警业务配置（MonitorConfig 命名空间；schema 唯一来源在 @repo/monitor） */
  monitor: MonitorConfigSchema,
  /**
   * 文件分享（`/s/{token}`，见 `docs/design/file-share.md`）。
   *
   * 只有一个变量：**Next ↔ server 的内部密钥**。
   * 分享链接由前端用自己的域名拼（server 不该知道分享页挂在哪个域），
   * 有效期由调用方传，缺省值写在 service 的常量里 —— 不需要配置。
   */
  share: z.object({
    /** `/share/resolve` 的调用凭证；空 = 该接口一律 404（分享页取不到字节） */
    internalSecret: z.string().default(''),
  }),

  /** 飞书应用凭据：未配置则不装配 LarkModule */
  lark: LarkConfigSchema.optional(),
  /** Kafka：未配置 brokers 则不装配 KafkaModule */
  kafka: KafkaConfigSchema.optional(),
  /**
   * 工作区运行时（执行环境 = 沙箱 / 非沙箱）：只放**部署边界**，
   * 用户选哪个在工具配置 `bash.execution` 里（见 `docs/design/workspace-runtime.md`）。
   */
  workspace: WorkspaceConfigSchema,
  /**
   * 工作区默认值（**部署决定，用户不选**）：新建工作区 / 懒创建的默认工作区按这里的后端与驱动建。
   * 无 Docker 的单机设 `WORKSPACE_DEFAULT_BACKEND=local`；云端保持默认 container。
   */
  workspaceAdmin: z
    .object({
      /** 新建工作区 / 默认工作区的驱动：host（本机）/ container（Docker）/ pod（Kubernetes） */
      defaultDriver: z.enum(['host', 'container', 'pod']).default('container'),
      /** 新会话是否写 `conversations/<id>` 工作目录；关掉即回到老行为（全部落工作区根） */
      conversationWorkdir: z.boolean().default(true),
    })
    .default({ defaultDriver: 'container', conversationWorkdir: true }),
  /**
   * 个人凭据的加密配置（`docs/design/workspace-cli-credentials.md` §6.4.2）。
   *
   * 主密钥来自环境变量（32 字节 base64），支持多把并存以便轮换：
   * - `PERSONAL_CREDENTIAL_KEYS`：`v1:<base64>,v2:<base64>`；
   * - `PERSONAL_CREDENTIAL_KEY`：单把的简写（等价于 `v1:<base64>`）；
   * - `PERSONAL_CREDENTIAL_KEY_CURRENT`：写入用哪一把，缺省 `v1`。
   *
   * 配了但长度不对 → **拒绝启动**（长度错等于强度错）；一把都没配则允许启动，
   * 但凭据写入会明确报错（与对象存储同一套"可降级"口径）。
   */
  credential: CredentialCryptoConfigSchema,
  /**
   * AI 模型模块配置（配置类数据：供应商 / 模型，见设计文档 §4.8）。
   *
   * 与本模块的数据表配套：只要"要不要用环境变量做首次种子"。
   * 密钥**明文入库**（2026-10-01 决定），所以这里不再有加密口令。
   */
  aiModel: z.object({
    /** 密钥加密口令（AES-256-GCM）；缺省回落 `jwt.secret`，两者都缺 → 服务层抛 3405 */
    /** 首次启动时是否允许用 `MASTRA_*` 环境变量种子初始化供应商与模型（库里有供应商就什么都不做） */
    seedFromEnv: z.boolean().default(true),
  }),
  /**
   * model-gateway（模型网关）连接配置。
   *
   * runtime 只向网关要目录、只把模型实例指向网关，**不再读任何供应商 key / 配置表**。
   */
  modelGateway: z.object({
    url: z.string().min(1).default('http://127.0.0.1:9992'),
    /** runtime ↔ 网关的内部令牌（`MODEL_INTERNAL_TOKEN`） */
    token: z.string().default(''),
    timeoutMs: z.coerce.number().int().positive().default(60_000),
  }),
})

export type ServerAppConfig = z.infer<typeof serverAppConfigSchema>

/** 空串视为未配置（env 常见写法 `KEY=`） */
/** 沙箱开关：新键 `AGENT_WORKSPACE_SANDBOX`（true/false）；旧键 `AGENT_WORKSPACE_MODE=off` 兼容 */
const parseSandbox = (env: NodeJS.ProcessEnv): boolean | undefined => {
  const raw = env.AGENT_WORKSPACE_SANDBOX?.trim()
  if (raw) return !['false', '0', 'off', 'no'].includes(raw.toLowerCase())
  const legacy = env.AGENT_WORKSPACE_MODE?.trim()
  if (!legacy) return undefined
  return legacy !== 'off'
}

const optional = (value: string | undefined): string | undefined => (value ? value : undefined)

const optionalNumber = (value: string | undefined): number | undefined => {
  if (!value) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : undefined
}

const parseBoolean = (value: string | undefined): boolean | undefined =>
  value === undefined ? undefined : value === 'true'

/**
 * 凭据主密钥：`PERSONAL_CREDENTIAL_KEYS`（`keyId:base64,...`）优先，
 * 其次单把简写 `PERSONAL_CREDENTIAL_KEY`（keyId 固定 `v1`）。
 */
const credentialKeysOf = (env: NodeJS.ProcessEnv): Record<string, string> | undefined => {
  const keys: Record<string, string> = {}
  for (const segment of (env.PERSONAL_CREDENTIAL_KEYS ?? '').split(',')) {
    const trimmed = segment.trim()
    if (!trimmed) continue
    const separator = trimmed.indexOf(':')
    if (separator <= 0) continue
    keys[trimmed.slice(0, separator).trim()] = trimmed.slice(separator + 1).trim()
  }
  const single = env.PERSONAL_CREDENTIAL_KEY?.trim()
  if (single) keys.v1 = single
  return Object.keys(keys).length > 0 ? keys : undefined
}

const parseList = (value: string | undefined): string[] | undefined =>
  value === undefined
    ? undefined
    : value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)

/**
 * 环境变量 → 嵌套配置。未设置的键留 `undefined`，由 schema 默认值兜底。
 */
export const mapServerEnv = (env: NodeJS.ProcessEnv): Record<string, unknown> => ({
  server: {
    port: optional(env.PORT),
    authEnabled: env.AUTH_ENABLED === undefined ? undefined : env.AUTH_ENABLED !== 'false',
    resetPasswordTokenTtlMinutes: optional(env.RESET_PASSWORD_TOKEN_TTL_MINUTES),
    appUrl: optional(env.WEB_URL),
    adminUrl: optional(env.ADMIN_URL),
    thirdPartyRedirectBaseUrl: optional(env.THIRD_PARTY_REDIRECT_BASE_URL),
    rateLimitWhitelist: parseList(env.RATE_LIMIT_WHITELIST),
    rateLimitTrustProxy: parseBoolean(env.RATE_LIMIT_TRUST_PROXY),
    keepAliveTimeoutMs: optional(env.KEEP_ALIVE_TIMEOUT_MS),
    headersTimeoutMs: optional(env.HEADERS_TIMEOUT_MS),
    appVersion: optional(env.APP_VERSION),
    adminSeedFromEnv: parseBoolean(env.ADMIN_SEED_FROM_ENV),
    shutdownTimeoutMs: optional(env.SHUTDOWN_TIMEOUT_MS),
  },
  db: {
    url: optional(env.DB_URL),
    sync: parseBoolean(env.DB_SYNC),
    poolSize: optional(env.DB_POOL_SIZE),
  },
  redis: {
    url: optional(env.REDIS_URL),
    keyPrefix: optional(env.REDIS_KEY_PREFIX),
  },
  jwt: {
    secret: optional(env.JWT_SECRET),
    expiresIn: optional(env.JWT_EXPIRES_IN),
  },
  password: {
    passwordHashRounds: optional(env.PASSWORD_HASH_ROUNDS),
  },
  storage: {
    provider: optional(env.OBJECT_STORAGE_PROVIDER),
    region: optional(env.OBJECT_STORAGE_REGION),
    bucket: optional(env.OBJECT_STORAGE_BUCKET),
    accessKeyId: optional(env.OBJECT_STORAGE_ACCESS_KEY_ID),
    secretAccessKey: optional(env.OBJECT_STORAGE_SECRET_ACCESS_KEY),
    endpoint: optional(env.OBJECT_STORAGE_ENDPOINT),
  },
  logger: {
    prefix: 'server',
    level: optional(env.LOG_LEVEL),
    pretty: env.NODE_ENV === undefined ? undefined : env.NODE_ENV !== 'production',
    loki: env.LOKI_HOST
      ? { host: env.LOKI_HOST, labels: { env: env.NODE_ENV ?? 'local' } }
      : undefined,
  },
  share: {
    internalSecret: optional(env.SHARE_INTERNAL_SECRET),
  },
  monitor: {
    enabled: env.ALERT_ENABLED === undefined ? undefined : env.ALERT_ENABLED !== 'false',
    emailTo: optional(env.ALERT_EMAIL_TO),
    instanceId: optional(env.MONITOR_INSTANCE_ID),
    retentionDays: optionalNumber(env.MONITOR_SAMPLE_RETENTION_DAYS),
  },
  notify: {
    lark: env.LARK_NOTIFY_RECEIVE_ID
      ? {
          receiveId: env.LARK_NOTIFY_RECEIVE_ID,
          receiveIdType: optional(env.LARK_NOTIFY_RECEIVE_ID_TYPE),
        }
      : undefined,
    email: env.ALERT_SMTP_HOST
      ? {
          host: env.ALERT_SMTP_HOST,
          port: optional(env.ALERT_SMTP_PORT),
          secure:
            env.ALERT_SMTP_SECURE === undefined ? undefined : env.ALERT_SMTP_SECURE !== 'false',
          user: optional(env.ALERT_SMTP_USER),
          pass: optional(env.ALERT_SMTP_PASS),
          from: env.ALERT_SMTP_FROM ?? '',
        }
      : undefined,
  },
  lark:
    env.LARK_APP_ID && env.LARK_APP_SECRET
      ? {
          appId: env.LARK_APP_ID,
          appSecret: env.LARK_APP_SECRET,
          domain: optional(env.LARK_DOMAIN),
        }
      : undefined,
  kafka: env.KAFKA_BROKERS
    ? {
        brokers: env.KAFKA_BROKERS,
        clientId: optional(env.KAFKA_CLIENT_ID),
        topicPrefix: optional(env.KAFKA_TOPIC_PREFIX),
        groupIdPrefix: optional(env.KAFKA_GROUP_ID_PREFIX),
        // 快失败相关（不填走 kits 默认：3s / 15s / 2 次 / 300ms / 5s 冷却）
        connectionTimeoutMs: optional(env.KAFKA_CONNECTION_TIMEOUT_MS),
        requestTimeoutMs: optional(env.KAFKA_REQUEST_TIMEOUT_MS),
        retryCount: optional(env.KAFKA_RETRY_COUNT),
        retryInitialDelayMs: optional(env.KAFKA_RETRY_INITIAL_DELAY_MS),
        unavailableCooldownMs: optional(env.KAFKA_UNAVAILABLE_COOLDOWN_MS),
      }
    : undefined,
  credential: {
    keys: credentialKeysOf(env),
    current: optional(env.PERSONAL_CREDENTIAL_KEY_CURRENT),
  },
  workspaceAdmin: {
    /**
     * 新建工作区（含懒创建的默认工作区）用哪个驱动：
     * - `container`（默认）：Docker 容器；
     * - `pod`：Kubernetes Pod；
     * - `host`：无 Docker 的单机（Windows / 自托管），工作区是自动分配的本机目录。
     */
    defaultDriver: optional(env.WORKSPACE_DEFAULT_DRIVER),
    conversationWorkdir: parseBoolean(env.WORKSPACE_CONVERSATION_WORKDIR_ENABLED),
  },
  workspace: {
    sandbox: parseSandbox(env),
    sandboxNetwork: optional(env.AGENT_WORKSPACE_SANDBOX_NETWORK),
    probeTimeoutMs: optionalNumber(env.AGENT_WORKSPACE_PROBE_TIMEOUT_MS),
  },
  aiModel: {
    // 未设置时留 undefined，由 schema 默认值（true）兜底
    seedFromEnv: parseBoolean(env.AGENT_SEED_FROM_ENV),
  },
  modelGateway: {
    url: optional(env.MODEL_GATEWAY_URL),
    token: optional(env.MODEL_GATEWAY_TOKEN),
    timeoutMs: optional(env.MODEL_GATEWAY_TIMEOUT_MS),
  },
})

/**
 * 加载并缓存服务端配置。**必须在 `NestFactory.create` 之前调用**：
 * 各模块的 `forRootAsync` 工厂是惰性的，但都要读到已加载的配置。
 */
export const loadServerAppConfig = (): Promise<ServerAppConfig> =>
  AppConfigFacade.initial({
    schema: serverAppConfigSchema,
    // 换来源只改这一行（如 `loader: 'consul', loaderOptions: { baseURL, key }`），shape 不变
    loader: envConfigLoader({ envFileName: '.env', mapEnv: mapServerEnv }),
  })
