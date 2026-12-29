# 三档响应壳体与多端布局

[导航](README.md) · [useActiveShell](../../src/web/hooks/useActiveShell.ts) · [MangosteenShell](../../src/web/MangosteenShell.tsx) · [MobileShell](../../src/web/mobile/MobileShell.tsx) · [shell.css](../../src/web/styles/shell.css)

## 三档壳体架构（`data-shell-tier`）

[useActiveShell.ts](../../src/web/hooks/useActiveShell.ts) 综合 `uiStore.shellPreference`（`auto | mobile | desktop`）与视口断点输出统一的三档壳体属性 `data-shell-tier`，全局弹窗统一托管于共享的 [WorkspaceDialogsHost](../../src/web/components/mangosteen/WorkspaceDialogsHost.tsx)，确保桌面、平板与移动端共享同一套领域状态与实时 `/ws` 同步：

| 档位 (`data-shell-tier`) | 自动断点 | 壳体结构 | 主内容安全宽度 |
| --- | --- | --- | --- |
| `expanded`（桌面） | `>= 1200px` | Canvas + 可调左栏（`220–420px`）+ Joined Paper Card（`CenterStage` + Split Inspector） | `CenterStage >= 420px` |
| `medium`（平板） | `768–1199px` | 竖屏 `56px` Icon Rail + `300px` 滑出抽屉；横屏 `260px` 可折叠左栏；右栏 Overlay Inspector | `CenterStage >= 540px` |
| `compact`（手机 PWA） | `< 768px` | 顶层 3-Tab 底栏 + Portal FAB；任务内全屏舞台 + 顶栏快切器 + `vaul` Snap Bottom Sheet | 单舞台 `max-w-[44rem]` |

## 桌面端（`expanded >= 1200px`）

原生桌面应用的侧栏按「新建任务 / 全部任务 / 自动化」平铺，以下才是时间流和项目切换。「自动化」在主区域独立管理各设备的规则，只有需要处理的异常计入角标。定时轮询不向任务列表增加新会话。

- **Canvas + Joined Paper Card**：外层窗口画布与左栏使用 `--surface-navigator`（无多余卡片边框与阴影）；右侧主工作台（`.mangosteen-workspace-desktop`）在 `>= 768px` 以 `12px` 圆角、`--surface-paper` 与 `--elev-2` 构成一整张连续纸卡（Tauri 无边框模式 `data-tauri="true"` 顶部齐平并保留交通灯与窗口按钮拖动区）。
- **可缩放左栏（`220–420px`）**：支持拖拽 `.left-panel-resizer` 持久化 `uiStore.sidebarWidth`；顶部「新建任务 / 收件箱」直接平铺于 `--surface-navigator`（无多余卡片边框）并与项目头、任务行共享 `16px` One Content Edge；列表采用 `32px` 严格单行高密度 [TaskRow](../../src/web/components/mangosteen/navigation/TaskRow.tsx)（零第二行副标题，完整状态/Diff/分支信息收拢进原生 `title` 提示）；包含统一收件箱（`⌘⇧I`，合并待处理分诊与卡片内联审批，同时保留 `⌘⇧J` 键盘快审浮层）、全局搜索（`⌘K`）、通用工作区与多节点项目树。
- **`48px` Quiet Header + MAX-1 条件栏**：中栏顶部固定 `48px` [TaskHeader](../../src/web/components/mangosteen/stage/TaskHeader.tsx)，通过 [TaskControlPopover](../../src/web/components/mangosteen/stage/TaskControlPopover.tsx) 收纳 Checks/Review/Delivery/Worktree 元信息；顶栏下方最多只出现 **1 条**互斥条件恢复条（429 冷却、配额耗尽、Hub 离线或本地合并后 `git push` 失败外显重试）。
- **`68cqw` Inspector + 全屏审查 + Diff+Terminal 双视图**：右侧检查器宽度上限放宽至 `max(360px, min(68cqw, calc(100cqw - 420px)))`，可一键进入 [FullscreenArtifactOverlay](../../src/web/components/mangosteen/inspector/FullscreenArtifactOverlay.tsx)（`z-[var(--z-fullscreen)]`，含 `14px` 顶缘渐隐遮罩 `.inspector-fullscreen-fade`），并支持 Diff 与底部停靠 PTY 终端通过 `.dual-terminal-resizer` 上下双视图并行调试。
- **全幅画布设置与审计子页签**：全局/项目设置扩展为全幅画布布局（保留脏状态离开拦截与焦点恢复）；Inspector 中 `Context + Runs` 收敛为「审计」子分段（[AuditSubTabs](../../src/web/components/mangosteen/inspector/AuditSubTabs.tsx)）。

## 平板端（`medium 768–1199px`）

- **竖屏（`768–1023px`，`data-tablet-layout="portrait"`）**：左侧常驻 `56px` [TabletIconRail](../../src/web/components/mangosteen/navigation/TabletIconRail.tsx)（位于 `z-[calc(var(--z-drawer)+1)]`），点击展开 `300px` `--surface-floating` 滑出抽屉，点击遮罩即收回。
- **横屏（`1024–1199px`，`data-tablet-layout="landscape"`）**：默认 `260px` 可折叠左栏，展开右栏时自动让出主舞台空间。
- **Overlay Inspector**：平板端右栏统一以右侧覆盖抽屉弹出（`min(560px, 82dvw)`，`z-[var(--z-drawer)]` + `.tablet-inspector-backdrop`），隐藏宽屏拖拽柄，确保 `CenterStage` 始终 `>= 540px`。
- **触控可见性**：配合 [base.css](../../src/web/styles/base.css) 中的 `.touch-visible`，在无悬停设备上常显关键操作按钮。

## 手机端 PWA（`compact < 768px`）

- **顶层 3-Tab 导航 + Portal FAB**：[MobileShell](../../src/web/mobile/MobileShell.tsx) 顶层提供「收件箱 / 项目 / 设置」3-Tab 底栏与右下角 Portal 新建药丸（`z-[var(--z-sticky)]`）；软键盘弹起或 `@container phone (height < 520px)` 时自动收起底栏与 FAB。
- **任务内沉浸舞台**：进入任务隐藏底栏，顶部 `48px` 标题栏化身为 [MobileQuickSwitcher](../../src/web/mobile/MobileQuickSwitcher.tsx)（半屏抽屉快切待处理/运行中/同项目任务），下方按需展示单行条件信号条；补齐 Retry、Rewind、`/ask` 采纳、文件预览与 Runs 审计。
- **`vaul` Snap Bottom Sheet**：[snap-sheet.tsx](../../src/web/components/ui/snap-sheet.tsx) 统一承载移动端 Diff、Plan（含引用模式与在线编辑）、Checks、Runs、Terminal（尊重远端默认 `403` 安全限制，开启后提供辅助键栏）与审批抽屉（`60dvh` / `92dvh` 两档吸附，`layer="drawer" | "dialog"`）。所有横向滚动代码块、Diff、终端与头部按钮均标注 `data-vaul-no-drag`，防止误触关闭抽屉。
- **视口锁滚与输入不裁剪**：`AppRoot` 级 [usePhoneViewport](../../src/web/mobile/usePhoneViewport.ts) 通过 `VisualViewport` rAF 同步 `:root --mobile-height` 并吸收 `safe-area-inset-*`；`.mobile-composer-dock` 保持 `overflow: visible` 确保 `/` 与 `@` 补全菜单永不被裁剪；移动端 Toast 固定在 `top-center` + 顶部安全区。
- **PWA 基建**：
  - `/manifest.webmanifest`（`index.html` 携带 `crossorigin="use-credentials"` 兼容 SSO 网关）、`192/512/maskable` 图标与独立打包 `/sw.js`（跳过 `/api/*` 与 `/ws*`，仅缓存 `res.ok && res.type === "basic" && !res.redirected` 响应防止 302 登录页污染，`MANGOSTEEN_DEV_WEB=1` 跳过注册）。
  - UI WebSocket `25s` `ping/pong` 心跳 + `visibilitychange` / `pageshow` / `online` 快速僵尸检测与缓存追平。
  - [pwa.ts](../../src/web/lib/pwa.ts) 对 `serviceWorker`、`setAppBadge`、SW 通知与 `share_target` 统一做 `window.isSecureContext` 守卫，局域网 HTTP 场景优雅降级；首期不包含服务端 VAPID Web Push。

## 滚动归属原则

- 横向与纵向 flex 列一律设置 `min-w-0` / `min-h-0`，对话阅读区禁止出现整栏横向滚动条（超宽表格、代码块、Diff 与终端各自局部滚动）。
- 容器查询断点（如 `.message-feed-shell` 在 `<= 559px` 隐藏 Turn Rail、`.task-diff` 在 `>= 599px` 展开 192px 文件树）均绑定面板自身宽度而非视口宽度。
