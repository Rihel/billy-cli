import 'dotenv/config'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Db, type AppLogger } from '@repo/kits'
import {
  AiModelEntity,
  AiProviderEntity,
  ConversationEntity,
  ModelGatewayUsageEntity,
} from '@repo/db'
import { GatewayUsageService } from '../src/modules/ai-usage/gateway-usage.service.js'

const silentLogger = {
  setContext: () => undefined,
  info: () => undefined,
  log: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
} as unknown as AppLogger

let db: Db
let service: GatewayUsageService

const REQUEST_PREFIX = 'test-gw-usage-'
const today = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)

beforeAll(async () => {
  db = new Db(
    {
      url: process.env.DB_URL!,
      sync: false,
      // ConversationEntity 只用来回表会话标题（页面不显示会话 id）
      entities: [ModelGatewayUsageEntity, AiProviderEntity, AiModelEntity, ConversationEntity],
    } as never,
    silentLogger,
  )
  await db.onApplicationBootstrap()
  if (!db.dataSource.isInitialized) throw new Error('数据库初始化失败')
  await db.dataSource.query('DELETE FROM model_gateway_usage WHERE request_id LIKE $1', [
    `${REQUEST_PREFIX}%`,
  ])
  service = new GatewayUsageService(db)
})

afterAll(async () => {
  await db.dataSource.query('DELETE FROM model_gateway_usage WHERE request_id LIKE $1', [
    `${REQUEST_PREFIX}%`,
  ])
  await db.dataSource
    .query("DELETE FROM agent_conversations WHERE id = 'conv-1'")
    .catch(() => undefined)
  await db.close()
})

describe('GatewayUsageService', () => {
  it('明细 / 汇总按调用口径统计（含失败尝试与缺失 usage）', async () => {
    const repo = db.getRepository(ModelGatewayUsageEntity)
    await repo.save([
      repo.create({
        requestId: `${REQUEST_PREFIX}1`,
        attempt: 1,
        runId: `${REQUEST_PREFIX}run-1`,
        conversationId: 'conv-1',
        providerId: 'prov-test',
        modelId: 'model-test',
        status: 'success',
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        costMicros: 25,
      }),
      repo.create({
        requestId: `${REQUEST_PREFIX}2`,
        attempt: 1,
        runId: `${REQUEST_PREFIX}run-1`,
        conversationId: 'conv-1',
        providerId: 'prov-test',
        modelId: 'model-test',
        status: 'error',
        httpStatus: 429,
        totalTokens: null,
        usageMissing: true,
      }),
    ])

    // 会话标题要按 conversationId 回表 join 出来（页面不显示会话 id，只显示标题）。
    // 用原生 SQL 而不是实体 save：实体上还有一堆非空列（last_active_at / 轮数…），
    // 这里只关心 id + title，不想为了造一条 fixture 去补全整行。
    await db.dataSource.query(
      `INSERT INTO conversations (id, user_id, agent_key, title, last_active_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, now(), now(), now())
       ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title`,
      ['conv-1', 'test-user', 'assistant', '测试会话'],
    )

    const list = await service.list({ page: 1, size: 10, from: today, to: today })
    expect(list.total).toBeGreaterThanOrEqual(2)
    const ours = list.items.filter((item) => item.requestId.startsWith(REQUEST_PREFIX))
    expect(ours).toHaveLength(2)
    expect(ours[0].conversationTitle).toBe('测试会话')
    expect(ours.some((item) => item.status === 'error')).toBe(true)

    const summary = await service.summary({ from: today, to: today })
    expect(summary.totals.calls).toBeGreaterThanOrEqual(2)
    expect(summary.totals.totalTokens).toBeGreaterThanOrEqual(15)
    expect(summary.byModel.some((item) => item.key === 'model-test')).toBe(true)
    expect(summary.byProvider.some((item) => item.key === 'prov-test')).toBe(true)
  })

  it('对账：没有对应 run 的调用账记为孤儿，不抛错', async () => {
    const result = await service.reconcile({
      page: 1,
      size: 10,
      from: today,
      to: today,
      onlyDiff: true,
    })
    expect(result.orphanRuns).toBeGreaterThanOrEqual(1)
    expect(result.items.some((item) => item.runId === `${REQUEST_PREFIX}run-1`)).toBe(true)
  })
})
