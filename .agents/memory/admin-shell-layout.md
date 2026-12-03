# admin 外壳：三棵树，导航只在左侧栏（画布例外，挂顶栏）

**查证优先级：必核**（路径与类名会随重构漂移，用前跑下面三条命令）

```bash
# ① 分区判据与切换组件在哪（2026-12-03 起在 AppNav，顶栏只是组合它）
grep -n "APP_SECTIONS\|export function SectionSwitch" apps/admin/src/components/AppNav.tsx
# ② 顶栏只剩画布那一处（管理台 / 会话页都应为 0 处）
grep -rln "AppTopBar" apps/admin/src/app
# ③ 共享 Sidebar 的容器仍是 fixed（管理台侧栏不再行内下移，改成顶到窗口上沿）
grep -n "fixed inset-y-0" packages/ui/src/components/ui/sidebar.tsx
```

## 地图

| 树 | layout | 覆盖 | 有什么 |
| --- | --- | --- | --- |
| 管理 | `app/(app)/main/layout.tsx` | 除下面两棵之外的 `/main/**` | **无顶栏**：悬浮侧栏（品牌 + AI 会话入口 / 模块菜单 / 底部账号 + 主题）+ `AppHeader`（h-11 标题）+ 内容 |
| 会话 | `app/(app)/(standalone)/main/layout.tsx` | `/main/ai/chat/**` | **无顶栏**：`chat-type-scale` 工作台，导航在会话左栏（← 返回管理台 / 品牌 / 新建会话 / 工作区 / 底部账号）；**收起 = 收到 0**，导航图标挪到会话标题左边 |
| 画布 | `app/(app)/(canvas)/main/layout.tsx` | `/main/ai/skills/[skillKey]` | **唯一还挂 `AppTopBar` 的树** + 全窗口编辑器 |

- 顶层分区只有两个：会话 / 管理。判据是纯函数 `apps/admin/src/lib/sections.ts`
  （`sectionOf` / `isChatPath`，前缀要带分隔符），切换组件在 `components/AppNav.tsx`；
  单测 `apps/admin/test/app-sections.test.ts`。
- **导航 2026-12-03 晚收口到侧栏**：管理台去顶栏 → 品牌 + 「AI 会话」菜单项在侧栏顶、账号 + 主题在底；
  会话页左栏顶部是「← 返回管理台」+ 品牌。**技能画布仍挂 `AppTopBar`** —— 它没有侧栏，
  不挂就切不出去。零件（品牌 / 切换 / 账号）只许有 `AppNav.tsx` 一份。
- 路由组不产生 URL 段，所以两棵树的地址仍是 `/main/...`；`proxy.ts` 的 matcher 不用动。

## 坑

- **共享 `Sidebar` 的容器是 `fixed inset-y-0 h-svh`**：顶栏横贯窗口上方后，它不会自己下移，
  会压在顶栏上。`AppSider` 用**行内 `style={{ top, height: calc(100svh - 顶栏高) }}`** 下移 ——
  别改成 `top-12` 之类的工具类：容器自带 `inset-y-0`，两个类谁覆盖谁取决于产物里的声明顺序。
- `SidebarProvider` 自带 `min-h-svh`：放在竖排 flex 里要传 `className="min-h-0 flex-1"`，
  否则整列比视口高、底部被裁。
- 会话页的字号基准（14px，2026-12-03 从 12px 抬回）由 `chat-type-scale` 包**整棵树**
  （顶栏已取消，没有"全局导航用另一套字号"的例外了）。
- **收起态没有导轨**：`collapsedSize={0}`，收起后左栏整块消失；导航图标（展开 / 返回管理台 / 新建会话）
  由 `chat-conversation` 的页头按 `ChatShellContext.sidebarCollapsed` 渲染在**标题左边**，
  空会话屏悬浮在左上角，账号头像补在页头右侧。拖拽停在 0~180 之间时 `handleSidebarResize`
  会等 160ms 再 `collapse()`，避免留下一条空白窄条（实测出现过 ~70px）。
- 会话页左栏的实心主按钮只给「新建会话」；「新建工作区 / 刷新」是标题行右侧的小图标 ——
  反过来（低频动作占主按钮、新建会话藏在 hover 里）是 2026-12-03 之前的老问题。

## 失效信号

- 共享 `Sidebar` 改成非 `fixed`（例如改用 grid/flow 布局）→ 上面「坑」的第 1 条与行内 style 都可删；
- 顶层分区增删 → 改 `APP_SECTIONS` + `lib/sections.ts` + 单测三处，`AppMenu` 里不要再放会话入口；
- 管理台也去掉顶栏时 → 把 `AppSider` 顶到窗口上沿（删行内 top/height），本卡片「两套导航落点」改回一套。
