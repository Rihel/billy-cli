import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common'
import type {
  ProviderListModelsRequest,
  ProviderListModelsResponse,
  ProviderProbeResponse,
} from '@repo/contracts'
import { AiProviderEntity } from '@repo/db'
import { Db } from '@repo/kits'
import { authStyleOf } from '@repo/shared'
import { ProviderKeyService } from '../keys/provider-key.service.js'
import { listProviderModels } from './provider-adapters.js'
import { ProviderProbeFailedError } from './probe.errors.js'

/** 解析后的供应商配置（探针用；key 只在内存） */
interface ProbeConfig {
  kind: string
  baseUrl: string | null
  apiKey: string | null
}

/**
 * 供应商探测：列模型 / 连通性测试。
 *
 * 从 main 迁入网关：**与供应商的交互（含明文 key）只在网关发生**，
 * main 只负责把结果 upsert 进库 / 返回给页面。
 */
@Injectable()
export class ProviderProbeService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(ProviderKeyService) private readonly keys: ProviderKeyService,
  ) {}

  async listModels(input: ProviderListModelsRequest): Promise<ProviderListModelsResponse> {
    const config = await this.resolve(input)
    // 无鉴权协议（Ollama）允许没有 key；其余必须有
    if (authStyleOf(config.kind) !== 'none' && !config.apiKey?.trim()) {
      throw new ProviderProbeFailedError(
        '该供应商未配置密钥，无法拉取模型明细；请先在「编辑供应商」里填入 API Key',
      )
    }
    const listing = await listProviderModels({
      kind: config.kind,
      baseUrl: config.baseUrl,
      apiKey: config.apiKey ?? '',
    })
    return {
      models: listing.models as ProviderListModelsResponse['models'],
      endpoint: listing.endpoint,
    }
  }

  async test(input: ProviderListModelsRequest): Promise<ProviderProbeResponse> {
    const startedAt = Date.now()
    try {
      const listing = await this.listModels(input)
      return {
        ok: true,
        modelCount: listing.models.length,
        error: null,
        endpoint: listing.endpoint,
        durationMs: Date.now() - startedAt,
      }
    } catch (error) {
      return {
        ok: false,
        modelCount: 0,
        error: messageOf(error),
        endpoint: error instanceof ProviderProbeFailedError ? error.endpoint : '',
        durationMs: Date.now() - startedAt,
      }
    }
  }

  private async resolve(input: ProviderListModelsRequest): Promise<ProbeConfig> {
    if (input.providerId) {
      const provider = await this.db
        .getRepository(AiProviderEntity)
        .findOne({ where: { id: input.providerId } })
      if (!provider) throw new NotFoundException(`供应商不存在：${input.providerId}`)
      /**
       * 同步 / 探测与运行时**用同一套 key 来源**（2026-12-03 用户裁决 A）：
       * 池里有 active 且未冷却的 key 就用它（按权重），池空才回落到供应商上的那把。
       * 否则会出现"运行时在轮换新 key、同步却还在用旧 key → 401"的割裂。
       */
      const picked = await this.keys.peek(
        provider.id,
        provider.apiKey ?? input.apiKey?.trim() ?? null,
      )
      return {
        kind: input.kind ?? provider.kind,
        baseUrl: provider.baseUrl ?? null,
        apiKey: picked.secret,
      }
    }
    if (!input.kind) throw new BadRequestException('缺少 kind（未保存先测时必须传）')
    return {
      kind: input.kind,
      baseUrl: input.baseUrl ?? null,
      apiKey: input.apiKey?.trim() || null,
    }
  }
}

const messageOf = (error: unknown): string => {
  if (error instanceof Error) return error.message
  return String(error)
}
