import { Inject, Injectable } from '@nestjs/common'
import { AppLogger } from '@repo/kits'
import type { AiToolEventModel } from '@repo/shared'
import { mergeToolSettings } from './tool.settings.js'
import type { AnyToolSpec, ToolEnvCaps, ToolSettings, ToolSpec } from './tools.types.js'

// ── 数据结构与端口 ──────────────────────────────────────────────────────

/** 配置行的形状（仓储读出来的结果；与实体解耦，测试可以直接造） */
export interface ToolConfigRow {
  enabled: boolean
  scope: string
  allowedAgents: string[] | null
  config: Record<string, unknown> | null
  limits: Record<string, unknown> | null
  title: string | null
  description: string | null
  /** 参数定义的 JSON Schema（代码声明的镜像；老行可能为 null） */
  paramSchema: Record<string, unknown> | null
  /**
   * 自定义事件声明的**镜像**（代码声明是唯一事实源；老行可能是空数组，见设计 §5.17）。
   *
   * 读出来的是 `AiToolEventModel[]`（入库时已归一化），与 `ToolSpec.events` 一一对应。
   */
  events: AiToolEventModel[] | null
  source: string
  /** 配置版本（`updated_at` 的 ISO；用于审计与缓存失效） */
  version: string
  /**
   * 秘钥**明文**（`{ 字段名: 明文 }`）。
   *
   * 明文入库是工程取舍（2026-10-01 决定）：提示串改为**读取时派生**（`hintOf`），
   * 所以这里不再有 `secretHints` 字段。
   */
  secrets: Record<string, string> | null
}

/** 配置来源（仓储实现它；测试给内存实现） */
export const TOOL_CONFIG_SOURCE = Symbol.for('ToolConfigSource')

export interface ToolConfigSource {
  load(spec: AnyToolSpec): Promise<ToolConfigRow | null>
}

/** env 上限的注入 token（生产由 `ai.module` 从 `agent` 配置取，测试给固定值） */
export const TOOL_ENV_CAPS = Symbol.for('ToolEnvCaps')

/** 时间线仓储的注入 token（分页回取用；避免 tools → runtime 的硬耦合） */
export const TIMELINE_REPOSITORY = Symbol.for('TimelineRepository')

// ── 生效配置读取 ────────────────────────────────────────────────────────

/** 配置缓存 TTL（毫秒） */
const CACHE_TTL_MS = 5_000

/**
 * 生效配置的读取服务（设计 §5.5）：读行 → 合并 → 进程内缓存。
 *
 * 为什么缓存 5 秒而不是永久：配置要"改完下一次调用生效"，而每次工具调用都查库太贵；
 * 5 秒是"人能感知的即时"与"QPS 下的开销"之间的折中；保存后还会**主动失效**（同进程立即生效）。
 * 多实例下别的实例最多晚 5 秒 —— 这条如实写在设计文档里，不假装强一致。
 */
@Injectable()
export class ToolConfigService {
  private readonly cache = new Map<string, { at: number; value: ToolSettings }>()

  constructor(
    @Inject(AppLogger) private readonly logger: AppLogger,
    @Inject(TOOL_CONFIG_SOURCE) private readonly source: ToolConfigSource,
    @Inject(TOOL_ENV_CAPS) private readonly caps: ToolEnvCaps,
  ) {}

  /** 取某个工具的生效配置（带缓存） */
  async settings<C>(spec: ToolSpec<C>): Promise<ToolSettings<C>> {
    const cached = this.cache.get(spec.key)
    const now = Date.now()
    if (cached && now - cached.at < CACHE_TTL_MS) return cached.value as ToolSettings<C>
    const row = await this.source.load(spec)
    const value = mergeToolSettings(spec, row, this.caps)
    this.cache.set(spec.key, { at: now, value: value as ToolSettings })
    return value
  }

  /** 保存后主动失效（同一进程内立刻生效；别的实例靠 TTL 过期） */
  invalidate(key?: string): void {
    if (key) this.cache.delete(key)
    else this.cache.clear()
    this.logger.debug('ai.tool.config.invalidated', { key: key ?? 'all' })
  }
}
