import { describe, expect, it } from 'vitest'
import type { AppLogger } from '../src/foundation/logger/app-logger.js'
import { Db } from '../src/db/db.js'

/** 记录 info 调用的日志器（只断言「连接前」那条，initialize 被替身挡住不真连库） */
const recordingLogger = () => {
  const infos: Array<{ message: string; payload?: unknown }> = []
  const logger = {
    setContext: () => undefined,
    debug: () => undefined,
    log: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    info: (message: string, payload?: unknown) => {
      infos.push({ message, payload })
    },
  } as unknown as AppLogger
  return { logger, infos }
}

class UserEntity {}
class OrderEntity {}
class AuditSubscriber {}

describe('Db 连接日志', () => {
  it('实体 / 订阅者打印成类名，不再是一串 null', async () => {
    const { logger, infos } = recordingLogger()
    const db = new Db(
      {
        url: 'postgres://user:pass@127.0.0.1:5432/demo',
        sync: false,
        poolSize: 5,
        entities: [UserEntity, OrderEntity],
        subscribers: [AuditSubscriber],
      },
      logger,
    )

    // 不真连库：本用例只验证「连接前」那条日志的内容
    db.dataSource.initialize = async () => {
      throw new Error('单测不连库')
    }

    try {
      await db.onApplicationBootstrap()
    } finally {
      await db.close()
    }

    expect(infos[0]?.message).toBe('正在链接到数据库...')
    expect(infos[0]?.payload).toEqual({
      url: 'postgres://user:pass@127.0.0.1:5432/demo',
      sync: false,
      poolSize: 5,
      entities: ['UserEntity', 'OrderEntity'],
      subscribers: ['AuditSubscriber'],
    })
  })

  it('未配置实体 / 订阅者时不打印这两个键', async () => {
    const { logger, infos } = recordingLogger()
    const db = new Db({ url: 'postgres://user:pass@127.0.0.1:5432/demo', sync: false }, logger)
    db.dataSource.initialize = async () => {
      throw new Error('单测不连库')
    }

    try {
      await db.onApplicationBootstrap()
    } finally {
      await db.close()
    }

    const payload = infos[0]?.payload as Record<string, unknown>
    expect(payload).not.toHaveProperty('entities')
    expect(payload).not.toHaveProperty('subscribers')
  })
})
