# 会话页右栏：导航取数源、子助手作用域与文件全屏预览

> **查证优先级：必核** —— 取数路径 / 字段 / 快照机制类结论，改动 chat 目录或 agent-runner 后重核。

## 结论（2026-11-15；2026-11-29 布局改版、2026-11-30 补全屏入口）

右栏（`right-panel.tsx`）自 2026-11-29 起是「左侧竖向导航 + 右侧内容」的资源管理器
（三栏 1:2:3 的第三段）。导航项的主语**跟着主区 tab 条走**（`activeRunId`）：

| 导航项 | 主会话 | 切到子 agent tab 时 |
| --- | --- | --- |
| 系统指令 | `POST /agent/instructions` 的会话快照 / 静态定义 | 同一接口传**子会话 id** → 我们交给子助手的完整指令（原稿 + 能力边界） |
| 技能 | 会话消息 parts 里 `skill` 工具调用 | 子 run 自己时间线派生（同一函数 `activatedSkillsOf`） |
| 任务 | `conversationPlanOf` 合流的当前计划 | `request_snapshot.task`（目标）+ 子 run 自己的 `plan` 事件 |
| 文件（`FilesGroup view="session"`） | 根会话文件树（`aiFiles`，OSS 持久） | **不切**：子助手写的就是父工作区 |
| 工作区（`FilesGroup view="workspace"`） | 本地工作区清单（`POST /agent/file/workspace`，一次全量 + 前端建树） | **不切**：同上 |

`文件` / `工作区` 是导航里**两棵独立的树**（2026-11-29 从两个平级 tab 改为资源管理器分组），
点文件在右侧内嵌预览。
两者都走「一次拿全量、前端 `buildWorkspaceTree` 拼树」，不分页 —— 分页只保留给模型工具 `workspace-files`。
工作区树**直接渲染当前可见行**（`flattenWorkspaceRows` 先按折叠状态拍平；2026-11-29 去掉 Virtuoso），
不再虚拟滚动。树要改结构时先看这个函数，别在递归里直接渲染。

**全屏预览（2026-11-30）**：内嵌预览顶栏最右的「全屏」把当前文件所在那棵树交给 `FilePreviewDialog`，
打开的是**旧弹窗默认形态**（弹窗本身全视口：左文件清单 + 顶栏 + 底栏都在）；要纯内容再用弹窗内的
「全屏」（`F` / `Esc` 先退全屏）。弹窗里切文件走 `useFileExplorer.selectAt`（只改 `selected`），
右栏选中与内嵌预览同步，正文查询 / 下载 / 删除复用同一条链路。

关键事实（不是猜测）：

- **子 agent 的系统指令 = 主 agent 现写的 `system_prompt` + 运行时追加的「能力与边界」尾巴**
  （`withCapabilityTail`）。起跑时把这份**最终文本**写一条 `kind=system` 的子会话时间线快照；
  `runs.request_snapshot.systemPrompt` 只有原稿（不含尾巴）。
- **快照 ≠ 模型最终收到的 system**：Mastra 在请求侧还会追加 `<available_skills>`（技能目录）
  和一段"技能不是工具"的说明（实测 2026-11-15，主会话同样如此）；快照里没有这两段。
- `instructions` 必须**先读快照、后查 agent 目录**：子 agent 的 key 是 `sub:<名字>`，不在目录里，
  先 `resolveAgentKey` 会抛 3303（子会话页的「系统指令」曾一直报错）。
- 没快照的子会话回 `source='unrecorded'`（`instructions` 空串），前端用 run detail 里的原稿兜底并注明。
- 子 agent **有任务清单**：planner 组 `child: 'allow'`，作用域按**会话**（子会话 = 自己那份），
  plan 事件落在子会话时间线，**不走父会话的流** —— 要看"边做边变"必须轮询时间线。
- 右栏复用主区 `SubRunView` 的同一个时间线 queryKey（`['ai','timeline',conversationId,'run',runId]`），
  两边共享一份缓存，不重复请求。

## 依据

- `apps/admin/src/app/(app)/(standalone)/main/ai/chat/right-panel.tsx`（`useSubAgentScope`）
- `apps/agent-runtime/src/modules/ai/runtime/agent-runner.ts`（`withCapabilityTail` + 子会话系统快照）
- `apps/main/src/modules/ai-admin/conversation/conversation.service.ts`（`instructions` 取数顺序）
- `apps/agent-runtime/test/ai-plan-subagents.test.ts`（快照内容与 seq 顺序）、
  `apps/main/test/ai-instructions-subagent.test.ts`（3303 回归）

## 核对命令

```bash
grep -n "withCapabilityTail\|kind: TimelineKind.System" apps/agent-runtime/src/modules/ai/runtime/agent-runner.ts
grep -n "unrecorded\|latestSystemPrompt" apps/main/src/modules/ai-admin/conversation/conversation.service.ts
grep -n "activeRunId\|useSubAgentScope" "apps/admin/src/app/(app)/(standalone)/main/ai/chat/right-panel.tsx"
grep -n "previewQueue\|selectAt\|FilePreviewDialog" "apps/admin/src/app/(app)/(standalone)/main/ai/chat/file-explorer.tsx"
grep -n "usePreviewFullscreen" apps/admin/src/components/file-preview-dialog.tsx apps/admin/src/components/preview-fullscreen.tsx
```

## 失效信号

- 子 agent 改成有静态提示词模板（那时"快照优先"的前提变了）；
- `request_snapshot` 改成存最终文本（前端就不需要 unrecorded 兜底）；
- 子 agent 的 plan 改成经父流推送（那时不需要轮询时间线）。
