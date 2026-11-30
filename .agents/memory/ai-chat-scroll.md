# 会话页滚动与轮次导航（不吸顶，右侧指示器）

**查证优先级：抽核**（会话页滚动 / 轮次导航相关改动、或升级 `use-stick-to-bottom` 时复核）
核对命令：
```bash
grep -n "ConversationAutoScroll\|resize={streaming" "apps/admin/src/app/(app)/(standalone)/main/ai/chat/chat-conversation.tsx"
grep -n "TurnNavigator\|sm:pr-12\|data-turn-index" "apps/admin/src/app/(app)/(standalone)/main/ai/chat/chat-conversation.tsx"
grep -n "EndAlignedPanel" "apps/admin/src/app/(app)/(standalone)/main/ai/chat/session-tabs.tsx"
grep -n "previousHeight ?" node_modules/.pnpm/use-stick-to-bottom@*/node_modules/use-stick-to-bottom/dist/useStickToBottom.js
```

## 结论

- `use-stick-to-bottom` 的规则：内容**第一次**长高用 `initial`，之后每次长高用 `resize`。
- 会话页挂载时已经渲染「正在加载会话历史…」占位（有高度），所以**历史到达算第二次长高** →
  用的是 `resize`。只把 `initial` 改成 `instant` **没有用**（2026-11-13 实测，用户仍看到滑动）。
- 正确做法：非流式的内容长高一律 instant ——
  `<Conversation initial="instant" resize={streaming && !loading ? 'smooth' : 'instant'} />`，
  只有流式输出才平滑跟随。
- 库把 `optionsRef.current = options` 放在**渲染期**，所以同一次提交里 `loading` 翻转后，
  ResizeObserver 回调读到的已经是新值（不必等 effect）。

## 2026-11-21 补充：两个「不会自动滚」的坑

- **用户发完新消息不滚**：`isAtBottom` 会被输入区上方 dock（任务卡 / 运行状态）的高度变化判成
  false，之后内容长高就不再跟随。修法是显式触发：`ConversationAutoScroll`（`@repo/ui` 的
  conversation.tsx）监听**最后一条 user 消息 id**，一变就 `scrollToBottom('smooth')` ——
  用户自己发消息是唯一"必须拉到底"的动作，流式增量不改变这个 id，所以不会抢视图。
- **切子 agent tab 停在顶部**：子 agent 面板原先只是普通 `overflow-auto`，没有任何贴底逻辑。
  现在用 `EndAlignedPanel`（session-tabs.tsx）：挂载即 `scrollTop = scrollHeight`，
  内容长高跟随时观察**内容元素**（时间线异步到货），用户自己上翻（距底 >24px）就停。

## 依据

- `apps/admin/src/app/(app)/(standalone)/main/ai/chat/chat-conversation.tsx` 的 `<Conversation>` props
- `useStickToBottom.js` 的 ResizeObserver 分支：`previousHeight ? options.resize : options.initial`
- `docs/dev-logs/2026-11-13.md`

## 失效信号

升级 `use-stick-to-bottom` 改了"首次长高"的判定，或换掉 `Conversation` / `ConversationAutoScroll`；
`EndAlignedPanel` 换成虚拟滚动（那时贴底要改 `scrollToIndex`）。

## 2026-11-30 起：不再吸顶，改右侧轮次指示器

- 用户口径：时间线**不再吸顶用户气泡**（2026-11-22 那套 sticky 已删），改右侧竖排指示器；
  气泡随正文滚走，位置感交给指示器。
- 实现移植自 DSH web 的 `TurnNavigator`（`packages/client/ui-chat/src/client/chat/`）：
  固定 10px 节距、**不压缩间距**（轮次多时轨道内滚动 + 两端渐隐）、当前轮自动居中
  （指针在轨道上时不挪，否则 mark 会从手底下滑走）、mark 热区 10px + tick 2px
  （静止 12px / 悬停 18px / 当前 20px 主色）、预览卡问句 1 行（50 字）+ 回答 3 行（120 字）、
  点击把正文对齐到顶部 24px。
- **当前轮按阅读线取**：滚动区顶 + `min(96px, 20% 视口高)` 之上最近的一轮（`turn-rail.ts`）；
  不能取滚动区顶本身（高气泡会提前跨过线）或视口里面积最大的（长回答里没有用户气泡）。
- billy 会话栏默认约 480px、没有 DSH 的右侧留白，**不能照搬 900px 隐藏阈值**：
  轨道距右边缘 16px（`right-4`，不贴边），`ConversationContent` 在 ≥sm 且 ≥2 轮时预留 `pr-12`（48px），
  预览卡向左展开（`right-full`），手机隐藏。
- **轮次分组仍然必要**：一个轮次容器一根 mark，点击按 `data-turn-index` 定位；
  历史首条不是用户消息时也自成一组（`chat-turns.ts`）。
- **10 行折叠保留**（`user-message-clamp.ts`）：按「行高 × 10」实测像素上限 + `scrollHeight`
  判溢出，不用 `-webkit-line-clamp`（`whitespace-pre-wrap` 下对用户自己打的换行计数不稳，Safari）。
  展开按钮回到正文右下（不再需要吸顶时的右上浮动）。

## 失效信号（补充）

换成虚拟滚动（那时当前轮/点击要按虚拟索引算）；DSH 改了 TurnNavigator 的节距 / 阅读线 / 阈值，
或本仓库改了会话栏默认比例（`sm:pr-12` 与 mark 尺寸要重算）；用户消息改成 Markdown 渲染
（折叠要按渲染块而不是纯文本行数）。
