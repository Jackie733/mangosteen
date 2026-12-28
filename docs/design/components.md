# 组件与核心交互模式

[导航](README.md) · [基础组件目录](../../src/web/components/ui) · [交互验收清单](review-checklist.md)

## 核心区域与设计契约

| 组件 / 入口 | 核心模式 | 修改时必须保留 |
| --- | --- | --- |
| [TaskRow](../../src/web/components/mangosteen/navigation/TaskRow.tsx) · [Sidebar](../../src/web/components/mangosteen/Sidebar.tsx) | One Content Edge（`16px`）& `32px` 严格单行任务行 | 仅订阅 `activeRunStatusByTaskKey` / `pendingElicitationCountByTaskKey`（流式 0 重绘）；严格单行 `h-8`（零第二行），左侧 `14px` 单状态灯/旋转器、中间截断标题（仅未读加粗，选中仅用中性底色 + `2px` 品牌左条）、右侧仅保留非默认分支/置顶/文件重叠/PR 极简标记与相对时间，悬停原地置换垂直居中兄弟 `⋯`（不挤压文案、不改行高）；状态摘要、Diff 统计与完整分支由原生 `title` 悬停按需呈现 |
| [TaskHeader](../../src/web/components/mangosteen/stage/TaskHeader.tsx) · [TaskControlPopover](../../src/web/components/mangosteen/stage/TaskControlPopover.tsx) | `48px` Quiet Header + MAX-1 条件条 | Checks/Review/Delivery/Worktree 汇总收入 Popover；本地合并成功但 `git push` 失败时外显重试；保留 Tauri 窗口控制迁移与交付后焦点落点 |
| [ExecutionSteps](../../src/web/components/mangosteen/ExecutionSteps.tsx) · [worklog/](../../src/web/components/mangosteen/worklog) | 安静 `WorkLog` 执行流 | 折叠态为 `28px` 摘要行（`> N steps · 意图` + 右对齐 `tabular-nums` `+add −del`）；展开不做高度动画防滚动跳动；首段非结构化碎句短缓冲 `<= 300ms`；保留子 Agent 缩进聚合与原始错误证据 |
| [Composer](../../src/web/components/mangosteen/Composer.tsx) · [ElicitationCard](../../src/web/components/mangosteen/ElicitationCard.tsx) · [ComposerHintLine](../../src/web/components/mangosteen/composer/ComposerHintLine.tsx) | 桌面原位审批变身 / 移动横幅+抽屉 | **桌面端**：待审批在 Composer 卡片内原位交叉淡化变身（配状态环、`1/N` 分页与 `mgs:focus-elicitation` 联动），切回自由 **Steer 介入**时通过 `cardDraftCache` 无损保留草稿与审批填写进度；**移动端**：Composer 顶部单行审批横幅 + [MobileApprovalSheet](../../src/web/mobile/MobileApprovalSheet.tsx) 消灭键盘嵌套滚动死锁；运行中始终允许排队发送与介入 |
| [SelectionIsland](../../src/web/components/mangosteen/conversation/SelectionIsland.tsx) | 划词批注 / 追问浮岛 | 桌面端支持在 Assistant 正文与 `plan.md` 划词唤起 `z-[var(--z-popover)]` 浮岛引用或直接追问（仅透明度淡入，不触发布局偏移）；移动端采用「引用模式」点选段落避开原生选区菜单遮挡 |
| [TaskDiffView](../../src/web/components/mangosteen/TaskDiffView.tsx) · [shikiDiffHighlighter.ts](../../src/web/lib/shikiDiffHighlighter.ts) | `@pierre/diffs` + `shiki` 零 WASM 高亮与分栏 | 使用 `shiki/engine/javascript` 零 WASM 引擎 + `github-light` / `github-dark-dimmed` 按需分批高亮（16 种精选语言）；支持 Unified / Side-by-Side Split（容器 `>= 680px`）、行级批注、[FullscreenArtifactOverlay](../../src/web/components/mangosteen/inspector/FullscreenArtifactOverlay.tsx) 全屏审查与 Diff+Terminal 上下双视图 |
| [MessageFeed](../../src/web/components/mangosteen/MessageFeed.tsx) | 连续阅读与证据回看 | Assistant 正文直落 `--surface-paper` 无气泡干扰；保留上滚暂停自动跟随、Turn Rail、ReviewCard、`/ask` 采纳、`RewindDialog` 与沙盒预览桥接 |
| [SettingsDialogLayout](../../src/web/components/mangosteen/SettingsDialogLayout.tsx) · [AuditSubTabs](../../src/web/components/mangosteen/inspector/AuditSubTabs.tsx) | 全幅画布设置与合并审计 | 全局/项目设置脱离窄弹窗升级为全幅画布并保留脏状态离开拦截与焦点恢复；Inspector 中 `Context` 与 `Runs` 合并为审计子分段 |

## Diff 比较命名与呈现约定

所有 Diff 入口（桌面 [TaskDiffView](../../src/web/components/mangosteen/TaskDiffView.tsx)、顶栏变更入口 [TaskHeader](../../src/web/components/mangosteen/stage/TaskHeader.tsx)、执行步骤内联补丁 [ExecutionSteps](../../src/web/components/mangosteen/ExecutionSteps.tsx)、移动端 [MobileDiffSheet](../../src/web/mobile/MobileDiffSheet.tsx)）共用 [diffLabels.ts](../../src/web/lib/diffLabels.ts) 纯函数与文案常量：

- **比较方向与版本角色**：任务级 Diff 统一表达为 `基准 <base> → 当前 <candidate>`（已关闭任务的交付快照为 `基准 <base> → 快照 <已交付 hash>`），与交付/合入方向（`源分支 → 目标分支`）严格区分；单次工具调用补丁标注 `编辑前 → 编辑后`。
- **文件计数与增删统计**：文件数统一使用 `N 个文件`（截断时为 `已显示 M / N 个文件`），增删统计使用 `+add` 与 Unicode 减号 `−del` + `tabular-nums`；无变更时不显示误导性的 `+0 −0`。
- **空差异与不可用状态**：空差异统一标题 `暂无代码变更` 并注明比较范围；失败统一标题 `无法获取代码变更` 并给出原因。
- **窄屏与长差异**：版本角色与方向箭头固定不收缩，长分支名与路径在自身容器内省略并保留 `title` 原文；超长补丁支持窗口截断展开、懒加载高亮与自动换行切换。

## 复用边界

- 交互原语（`Button`、`Badge`、`Dialog`、`Popover`、`Select`、`SnapSheet`、`Toast`）优先复用 [src/web/components/ui](../../src/web/components/ui)，严禁绕过语义 `--z-*` 阶梯与中性 `--color-accent` 悬停约束。
- 有后果操作统一使用 [AlertDialog](../../src/web/components/ui/alert-dialog.tsx)，按钮文案写明具体动作（如“关闭任务”），明确取消、防重与失败恢复路径。
