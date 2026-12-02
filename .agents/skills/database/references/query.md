# 查询：怎么写（database 引用文件）

> 本文件是 `database` skill 的组成部分，由主 SKILL.md 引用。
> 实现读接口 / 列表 / 详情 / 搜索时必读。代码以 `apps/main/src/modules/user/user.repository.ts`
> 为参考实现（user / admin / monitor 的 repository 同构）。

## 1. 取 repository

repository 注入 `Db`（DataSource 统一入口），私有 `repo()` 惰性拿实体仓库：

```ts
constructor(@Inject(Db) private readonly db: Db) {}

private async repo() {
  return this.db.getRepository(XxxEntity)
}
```

## 2. 简单查询：`findOneBy` / `findBy`

- 按主键 / 唯一键取单行：`repo.findOneBy({ id })`、`findByEmail` → `findOneBy({ email })`。
- 返回 `null` 表示查无——**由 service 抛业务错误**（`XxxNotFoundError`），repository 不抛、
  不裸抛 null 出接口（见 `develop-backend-api` 鲁棒性）。
- 默认过滤软删行（见 data-access.md §4）。

## 3. 复杂查询：`createQueryBuilder`

- 动态条件用 `if` 分支 `andWhere`，**避免拼 SQL**，值一律绑定参数：

```ts
const builder = repo.createQueryBuilder('t')
if (keyword) {
  builder.andWhere('t.title ILIKE :keyword', { keyword: `%${keyword}%` })
}
```

- **排序列必须走 DTO 白名单**：`orderBy` 由 schema 限定枚举（如
  `orderBy: z.enum(['updatedAt', 'createdAt'])`）后再拼进模板串——直接拼接前端传入列名
  就是 SQL 注入面（user / alert-log repository 均为此写法）。
- 关键字搜索：`ILIKE :keyword`（大小写不敏感）；`%kw%` 无法走索引的量级问题见
  [indexing.md](./indexing.md) §5。

## 4. 分页：两种工具（@repo/kits db/pagination.ts）

- **页码分页**（后台管理列表默认）：`pageWith(builder, page, size)` →
  `{ data, total }`，内部做 skip / take + count：
  ```ts
  const { data, total } = await pageWith(builder, page, size)
  return { items: data.map(toXxx), total, page, size }
  ```
- **游标分页**（数据增长快、需要稳定翻页）：`cursorPageWith(builder, options)`，
  排序必须与 `cursorColumns` + `order` 一致，配 `(updatedAt, id)` 索引
  （游标列表的 cursor 实现；游标字段按业务命名）：
  ```ts
  builder.orderBy('t.updatedAt', 'DESC').addOrderBy('t.id', 'DESC')
  const result = await cursorPageWith<UserEntity>(builder, {
    cursorColumns: ['updatedAt', 'id'],
    cursorValues: cursor ? [new Date(cursor.updatedAt), cursor.id] : undefined,
    getCursor: (row) => ({ updatedAt: row.updatedAt.toISOString(), id: row.id }),
    order: 'desc',
    size,
  })
  ```
- **深翻页**：offset 翻页越翻越慢（skip 大）。`@repo/kits` 还提供
  `pageWithDeferred` / `cursorPageWithDeferred`（先只取主键再回表，当前业务未用，
  极大表启用）。列表别默认给「跳页到第 N 万页」的能力。

## 5. 批量写入（@repo/kits 纯函数 / `DbService` 统一入口）

导入 / 同步 / 批处理别在循环里逐条写库。当前业务 repository 的写法是注入 `Db` + 调纯函数
（`batchInsert` / `batchSave` / `batchUpsert` / `safeDelete` 等，见
`apps/main/src/modules/user/user.repository.ts`）；kits 另提供 `DbService` 注入式统一入口
（与纯函数同名同参，自动带默认 manager 与操作人），需要时 `@Inject(DbService)` 直接用：

```ts
constructor(@Inject(DbService) private readonly dbService: DbService) {}

// 无关联的纯数据写入：一条 INSERT ... VALUES (...)，不触发实体钩子、不级联
await this.dbService.batchInsert(UserEntity, rows, { chunkSize: 100, concurrency: 5 })
// 有关联关系、需要实体钩子：走 save（每条一次 SELECT 判断 INSERT/UPDATE，更慢）
await this.dbService.batchSave(rows)
// 导入 / 同步：INSERT ... ON CONFLICT DO UPDATE，无需预判存在
await this.dbService.batchUpsert(UserEntity, rows, ['sku'], { chunkSize: 100 })
// 软删 + 记操作人（实体须继承 AuditEntity）
await this.dbService.safeDelete(UserEntity, { id })
```

比裸函数少传两个到处都有的参数：**默认 manager**（`Db.dataSource.manager`）与
**默认操作人**（`getAuditUser()`，与 `AuditSubscriber` 同源，可用 `{ operatorId }` 覆盖）。
内核是可单测纯函数（`db/batch.ts` / `db/safe-delete.ts` / `db/sql.ts`），脱离 DI 时直接调用
（签名里显式吃 `manager`）。

- **事务内必须显式传事务 manager**：`this.dbService.batchInsert(UserEntity, rows, {}, manager)`。
  不传会落到根 manager 上**脱离事务**。并发度经 `resolveBatchConcurrency` 解析，
  `manager.queryRunner.isTransactionActive` 为真时强制降为 1——事务里开并发会争用同一连接与
  事务快照，轻则排队重则死锁。
- **部分失败不静默**：任一分片失败不阻断其余分片，全部结束后聚合抛 `BatchOperationError`
  （携带 `failedChunks` 与各分片原始异常），调用方可据此重试或告警。
- 自定义批量逻辑（批量删 / 批量更新）用底层 `batch(items, handler, options)` 骨架。
- 排查复杂查询用 `this.dbService.getFullSqlStatement(builder)`（或同名纯函数）把占位符还原成
  完整 SQL（仅调试，勿执行）；要打日志自己打：`this.logger.debug(this.dbService.getFullSqlStatement(builder))`
  —— `DbService` 不注入 `AppLogger`（它不产生运维日志），而 repository / service 本就注入了。
- **分页同理**：四个分页函数在业务侧由 `Db` + 纯函数调用（当前实现），`DbService` 上的
  `pageWith` / `pageWithDeferred` / `cursorPageWith` / `cursorPageWithDeferred` 只是把同一批
  纯函数接进容器，需要时再用。

## 6. 防 N+1 与关联加载

- 仓库现状是**单表查询**（无关联实体）；若引入关系，遵守：
  - 循环里逐条查库 → 改为收集 id 后一次 `WHERE ... IN (...)` / join 取齐再内存组装；
  - 需要带出关联行用 `leftJoinAndSelect`，但**别在分页查询里 join 一对多集合**
    （行数会翻倍，total 失真）——先分页主表再按 id 批量补关联。
- 只查所需列：`select` 指定列 / 响应经 `toXxx()` 裁剪（同时是性能与安全）。

## 7. 拆查询：不写超大 SQL

一条 SQL 只回答一个问题。用户请求里的查询，连表 ≥3 张就拆开；聚合也别指望一条 SQL 从头算到尾
—— 这类 SQL 一旦慢了，看不出来慢在哪，索引也没法针对其中一段建。

- **连表 ≥3 张就拆**：拆成几条单表或两表的查询，自己排先后。有前后依赖的按顺序串；
  没有依赖的并行发，一次请求最多同时 4 条（连接池默认 10，见 `packages/kits/src/db/db.config.ts`，
  每个请求都开 4 条并发时，并发请求一多就会排队）。同一事务里的查询不要并行——
  一个连接跑不了并发，提交前的事务还容易被拖长。
- **`relations` 也算连表**：`find({ relations: { a: true, b: true, c: true } })`、
  `setFindOptions({ relations })` 跟手写 `.leftJoin()` 是一回事，挂到 3 个以上同样要拆；
  关系装饰器开 `eager: true` 更重——每次 `find` 都隐式 join。仓库现在没有关联实体
  （`@ManyToOne` 不用，见主文件的「不加物理外键」），一旦引入关系，这两条同样适用；
  `check:sql` 已按这个口径拦。
- **聚合前先缩小范围**：时间窗、状态、归属这些条件走索引，先把行数压到几千行以内，
  再在代码里用 `Map` 分组、求和、算均值、排序取前 N。压不下来（表本身几十万、上百万行）
  就别把明细拉进内存。
- **压不下来就建汇总表**：按业务日 + 维度各存一行，唯一键防重，定时任务重算
  （连迟到数据和历史修正一起重算），页面只读这张小表。仓库里现成的是
  `ai_usage_daily` / `ai_usage_daily_dimension`：`AiUsageScheduler` 每 10 分钟重算今天和昨天，
  读接口只读汇总行，再在 `aggregateBuckets` 里排前 10。
- **汇总表和明细对不上时以明细为准**，汇总表可以重算；接口返回的日期就是数据的截止日。
- **定时任务、初始化回填里的完整聚合 SQL 不算违规**（多段 CTE、几十个 sum 都行）
  —— 它不在用户请求路径上，只算一天或一段。反过来：别把定时任务那种 SQL 搬进接口。
- **对账必须同源**：两个口径核对、汇总和明细比对，一条 SQL 出结果，或几条放进同一事务；
  拆成多次查询会读到不同时间点的数据，数字对不上还查不出原因。

反例：一条 SQL 里 5 张表 join + 三层子查询 + `json_agg` 拼报表。慢了不知道从哪查，
加索引也不知道该加哪张表。

检查项：请求路径无连表 ≥3 张；聚合前有限范围的条件；大表聚合读汇总表；并行查询 ≤4；
对账未拆成多次查询。

## 8. 原生 SQL 的边界

- 常规 where / 排序 / 分页都用 queryBuilder，**不手写 SQL 字符串**。
- 只有 queryBuilder 表达不动时才用原生（复杂聚合、窗口函数、递归 CTE）：
  `this.db.query(sql, params)`（DataSource.query，同样绑定参数）。
- 写完仍是参数化语句；raw SQL 属于「能力放置位置」的例外，需注释说明为什么。
- 原生 SQL 同样守 §7：连表 ≥3 张、要扫全表的聚合不在请求路径上写；放定时任务里可以。

检查项：值全部绑定参数；排序列 schema 白名单；游标与索引配套；无循环内查库；
分页未 join 一对多；响应经映射裁剪；请求路径无连表 ≥3 张的大 SQL，大表聚合读汇总表。
