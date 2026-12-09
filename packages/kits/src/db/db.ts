import { createDb, DATA_SOURCE_NAME } from './create-db.js'
import { deleteDataSourceByName } from 'typeorm-transactional'
import type { EntityTarget, ObjectLiteral, Repository } from 'typeorm'
import type { DataSource, DataSourceOptions } from 'typeorm'
import { AppLogger } from '../foundation/logger/app-logger.js'
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common'
import { DbConfig } from './db.config.js'
import { coalesceAsync } from 'promise-coalesce'
export type { DataSource } from 'typeorm'

/**
 * 把实体 / 订阅者列表映射成类名，供连接日志使用。
 *
 * 这两项是**类构造器数组**：直接交给 logger 做 JSON 序列化时函数会变成 `null`，
 * 日志里就成了 `entities: [null, null, …]` —— 排障时第一反应是「实体没注册」，
 * 与真的漏注册无法区分。实体注册本身是正常的，日志只要可读即可。
 */
const classNamesOf = (items?: unknown[]): string[] | undefined =>
  items?.map((item) => (typeof item === 'function' ? item.name : String(item)))

@Injectable()
export class Db implements OnApplicationBootstrap, OnApplicationShutdown {
  readonly dataSource: DataSource

  constructor(
    @Inject(DbConfig) private config: DbConfig,
    @Inject(AppLogger) private readonly logger: AppLogger,
  ) {
    this.dataSource = createDb({
      url: config.url,
      synchronize: config.sync,
      logging: false,
      poolSize: config.poolSize,
      entities: config.entities as DataSourceOptions['entities'],
      subscribers: config.subscribers as DataSourceOptions['subscribers'],
    })
  }

  private async connect() {
    await coalesceAsync('connect-db', async () => {
      try {
        const { entities, subscribers, ...rest } = this.config
        const payload: Record<string, unknown> = { ...rest }
        // 没配就不带这两个键（配了才打印类名），避免 undefined 在日志里占位
        if (entities) payload.entities = classNamesOf(entities)
        if (subscribers) payload.subscribers = classNamesOf(subscribers)
        this.logger.info('正在链接到数据库...', payload)
        await this.dataSource.initialize()
        this.logger.info('数据库连接已就绪')
      } catch (error) {
        this.logger.error('数据库连接失败', { error })
      }
    })
  }

  getRepository<T extends ObjectLiteral>(target: EntityTarget<T>): Repository<T> {
    return this.dataSource.getRepository(target)
  }

  /** 应用启动：初始化 DataSource 连接。 */
  async onApplicationBootstrap(): Promise<void> {
    await this.connect()
  }

  /** 应用停止：释放连接池。 */
  async onApplicationShutdown(): Promise<void> {
    await this.close()
  }

  async close(): Promise<void> {
    await coalesceAsync('disconnected-db', async () => {
      if (this.dataSource.isInitialized) {
        this.logger.info('正在关闭数据库连接')
        await this.dataSource.destroy()
        this.logger.info('数据库连接已关闭')
      }
      // 顺手从 typeorm-transactional 的注册表移除本条：
      // 它按 **名字** 注册，TypeORM 1.x 的 DataSource 没有 name 字段（实测 undefined），
      // 所以必须用注册时的同一个常量；否则删的是 undefined，同一进程里再次 `new Db(...)`
      // 会直接抛 "DataSource with name \"default\" has already added"（单测里尤其明显）
      deleteDataSourceByName(DATA_SOURCE_NAME)
    })
  }
}
