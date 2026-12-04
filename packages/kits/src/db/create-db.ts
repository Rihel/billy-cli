import { DataSource, type DataSourceOptions } from 'typeorm'
import { addTransactionalDataSource, initializeTransactionalContext } from 'typeorm-transactional'

/** 本工程固定 PostgreSQL：从 DataSourceOptions 联合类型中取出 PG 分支 */
export type PostgresDataSourceOptions = Extract<DataSourceOptions, { type: 'postgres' }>

/**
 * typeorm-transactional 的注册名。
 *
 * TypeORM 1.x 的 `DataSource` **没有 `name` 字段**（实测为 `undefined`），
 * 所以注册与关闭必须共用同一个常量，不能依赖 `dataSource.name`。
 */
export const DATA_SOURCE_NAME = 'default'

/**
 * 创建并注册 TypeORM DataSource（kits 的 Db 统一入口内部使用）。
 *
 * `type` 由本工厂固定为 postgres，调用方无需（也不应）再传 ——
 * DataSourceOptions 是按 driver 判别的联合类型，若由调用方传 type，spread 后无法正确判别。
 */
export const createDb = (options: Omit<PostgresDataSourceOptions, 'type'>): DataSource => {
  // 库要求 initializeTransactionalContext 必须先于 addTransactionalDataSource 执行：
  // 未初始化时访问 dataSource.manager / repo.manager 会抛
  // "No storage driver defined ... please call initializeTransactionalContext()"。
  // 幂等，重复调用安全。
  initializeTransactionalContext()
  const db = new DataSource({
    ...options,
    type: 'postgres',
  } as PostgresDataSourceOptions)
  return addTransactionalDataSource({ name: DATA_SOURCE_NAME, dataSource: db })
}
