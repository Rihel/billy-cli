import { Body, Controller, HttpCode, Inject, Post, UseGuards } from '@nestjs/common'
import {
  AiMemoryListSchema,
  AiMemoryRemoveSchema,
  AiMemoryUpdateSchema,
  type AiMemoryListDto,
  type AiMemoryRemoveDto,
  type AiMemoryModel,
  type AiMemoryUpdateDto,
} from '@repo/shared'
import { AdminAuthGuard } from '../admin/admin-auth.guard.js'
import { MemoryService } from '@repo/ai-data'
import { MemoryOwnerService } from './memory-owner.service.js'

/**
 * 长期记忆管理路由（`/ai-memory/*`，**全部后台管理员鉴权** + 全部 POST）。
 *
 * 只做 HTTP 边界：入参经 `@Body({ schema })` 校验后交给 service。
 * 错误码：3315 不存在 / 3316 超限 / 3317 内容不合法。
 */
@Controller('ai-memory')
@UseGuards(AdminAuthGuard)
export class MemoryController {
  constructor(
    @Inject(MemoryService) private readonly memories: MemoryService,
    @Inject(MemoryOwnerService) private readonly owners: MemoryOwnerService,
  ) {}

  /**
   * 列表（分页 + 用户 / 类型 / 来源 / 启停 / 关键字筛选）。
   *
   * 每行补一个 `ownerName`：页面不显示主键 id，归属要能读出来（2026-12-03 口径）。
   * 只在读接口补，写接口与实体不变。
   */
  @Post('list')
  @HttpCode(200)
  async list(@Body({ schema: AiMemoryListSchema }) input: AiMemoryListDto) {
    const page = await this.memories.page(input)
    const names = await this.owners.resolveNames(page.items.map((item) => item.userId))
    return {
      ...page,
      // 显式挑字段，不 spread 实体：实体带着 `created_by` / `updated_by` / `deleted_by`
      // 这类审计列，直接摊给前端会把内部信息漏出去（tsgolint 的 no-misused-spread 也不允许）。
      items: page.items.map((item) => ({
        id: item.id,
        userId: item.userId,
        agentKey: item.agentKey,
        kind: item.kind as AiMemoryModel['kind'],
        memKey: item.memKey,
        content: item.content,
        source: item.source as AiMemoryModel['source'],
        pinned: item.pinned,
        enabled: item.enabled,
        useCount: item.useCount,
        lastUsedAt: item.lastUsedAt,
        expiresAt: item.expiresAt,
        metadata: item.metadata,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        ownerName: names.get(item.userId) ?? null,
      })),
    }
  }

  /** 更新（内容 / 类型 / 置顶 / 启停；归属与 key 不可改） */
  @Post('update')
  @HttpCode(200)
  update(@Body({ schema: AiMemoryUpdateSchema }) input: AiMemoryUpdateDto) {
    return this.memories.update(input)
  }

  /** 软删（数据仍在库里，后台不再列出） */
  @Post('remove')
  @HttpCode(200)
  async remove(@Body({ schema: AiMemoryRemoveSchema }) input: AiMemoryRemoveDto) {
    await this.memories.remove(input.id)
    return { removed: true }
  }
}
