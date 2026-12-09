# Db 就绪与启动期定时器

> **查证优先级：必核** —— 新增「启动即轮询 / 定时」且会访问 DataSource 的服务前必看。

## 结论（2026-12-09）

- Nest 钩子顺序是「全部 `onModuleInit` → 全部 `onApplicationBootstrap`」；`Db` 在
  `onApplicationBootstrap` 里才 `dataSource.initialize()`。
- 在 `onModuleInit` 里起 `setInterval` 并直接查库的服务，启动头几秒会撞
  `No metadata for "XxxEntity" was found.` 刷 ERROR —— 看着像实体漏注册，实际是生命周期错位。
- 正确做法：定时器放 `onApplicationBootstrap`；`tick()` 开头判
  `if (!this.db.dataSource.isInitialized) return`（轮询幂等，就绪后下一轮补；
  连接失败时也安静空转，不刷误导性 ERROR）。
- 实例：`ConversationRunQueueDispatcher`（`apps/agent-runtime/src/modules/ai/runtime/queue/run-queue.dispatcher.ts`）已按此改。

## 顺带的日志坑

- `Db` 的 `entities` / `subscribers` 是**类构造器数组**，直接交给 logger 序列化成
  `[null, null, …]`；连接日志已映射成类名（`packages/kits/src/db/db.ts` 的 `classNamesOf`）。

## 核对

```bash
grep -n "onApplicationBootstrap\|isInitialized" apps/agent-runtime/src/modules/ai/runtime/queue/run-queue.dispatcher.ts
grep -n "classNamesOf" packages/kits/src/db/db.ts
```

失效信号：`Db` 改为构造期 / `onModuleInit` 初始化，或改用 `Scheduler` 等钩子无关的调度器；
那时按新的就绪语义重核。
