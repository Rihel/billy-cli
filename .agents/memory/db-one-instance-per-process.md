# Db 一个进程同时只能存在一个实例

> **查证优先级：必核** —— 同进程要建第二个 Db / 切库前必看；换 typeorm-transactional 或 TypeORM 大版本后重核。

## 结论（2026-12-04 实测）

- `@repo/kits` 的 `Db` 构造时经 `createDb()` 调 `addTransactionalDataSource()`，以固定名 `default`
  注册进 typeorm-transactional（名字是 `packages/kits/src/db/create-db.ts` 的 `DATA_SOURCE_NAME`）。
- **同一进程里同时** `new Db()` 两个会抛 `DataSource with name "default" has already added`。
- `Db.close()` 按 `DATA_SOURCE_NAME` 删除注册（2026-12-04 修复；此前用 `this.dataSource.name`，
  TypeORM 1.x 下该值是 `undefined`，删不掉、关掉再建也失败）。**关闭后可以再建**。
- 因此测试里「建库 → 关 → 连测试库 → 关 → 删库」可以同进程顺序做；**同时**两个仍不行，
  需要并行连接就开子进程（或改注册名）。

## 核对

```bash
grep -n "DATA_SOURCE_NAME" packages/kits/src/db/create-db.ts packages/kits/src/db/db.ts
```

失效信号：`Db` 支持自定义注册名（那时按名字常量核对），或不再用 typeorm-transactional。
