# 组件与核心交互模式

[导航](README.md) · [ui_kit.rs](../../apps/desktop/src/theme/ui_kit.rs) · [交互验收清单](review-checklist.md)

## 核心区域与设计契约

| 组件 / 入口 | 源码位置 | 核心模式与必须保留的契约 |
| --- | --- | --- |
| 侧栏与任务行 | [sidebar.rs](../../apps/desktop/src/views/shell/sidebar.rs) | `32px` 严格单行虚拟化任务行；仅订阅 `nav` / `workspace` 通道（60Hz 流式 0 重绘）；支持 `↑`/`↓`/`Enter` 键盘遍历；选中仅用中性底色 + 左侧品牌细条；时间线模式保留项目归属标签；所有截断行与图标按钮附带原生 `Tooltip` |
| 对话顶栏与消息舞台 | [header.rs](../../apps/desktop/src/views/chat/header.rs) · [view.rs](../../apps/desktop/src/views/chat/view.rs) · [scroll.rs](../../apps/desktop/src/views/chat/scroll.rs) | `48px` Quiet Header（标题内联编辑自动聚焦、`Esc` 取消、不因失焦误提交；按 OS 显示「在 Finder / 资源管理器 / 文件管理器中打开」）；单一「回到底部」悬浮按钮；历史任务 `WorkLog` 展开时按需懒加载完整 trace 并触发 `remeasure_items`；Mermaid 卡片支持复制原始源码 |
| 输入区与原位审批 | [composer/view.rs](../../apps/desktop/src/views/composer/view.rs) · [elicitation.rs](../../apps/desktop/src/views/chat/elicitation.rs) | 输入框 `auto_grow` + 防抖草稿持久化（仅写本地状态不唤醒壳体通道）；运行中可排队/介入；发送失败完整恢复正文与附件；`ElicitationCard` 仅在非文本输入焦点启用 `1–9` 快捷选项、支持 `URL` 模式校验与安全外链打开、并展示可达的校验提示 |
| Diff 与交付检查器 | [diff_view.rs](../../apps/desktop/src/views/diff_delivery/diff_view.rs) · [checks_context.rs](../../apps/desktop/src/views/diff_delivery/checks_context.rs) · [modals.rs](../../apps/desktop/src/views/diff_delivery/modals.rs) | 真实接入 `branch` / `working_tree` / `commit` 范围切换、worktree 文件重叠提示与 `sync_worktree`；支持单条检查重跑与日志抽屉；4 个交付/回退弹窗统一使用 `modal_dialog_shell_with_header_action` 并提升至根层渲染，支持 `Esc`/`Enter` 与 Rewind Undo |
| GPU PTY 终端 | [terminal/view.rs](../../apps/desktop/src/terminal/view.rs) | 按 `(profile_id, task_id)` 保留会话不随切换销毁；按键事件严格 `stop_propagation`，屏蔽 macOS `Cmd+*` 误穿透 PTY；搜索栏支持 `Cmd/Ctrl+V`；触控板高精度分数滚动；完整 Plum Token 配色与中文界面 |
| 沙盒预览 | [sandbox_preview/view.rs](../../apps/desktop/src/sandbox_preview/view.rs) | 严格惰性创建 `gpui-webview`，使用本地内置 `/vendor/mermaid.min.js` 离线渲染；Inspect / 全屏共用单一挂载实例并自动在切换任务时清空上一任务 HTML |
| 设置画布与自动化 | [canvas.rs](../../apps/desktop/src/views/settings/canvas.rs) · [automations.rs](../../apps/desktop/src/views/settings/automations.rs) | 全幅设置画布，所有页签统一使用 `current_tokens` + `ui_kit`；密码/飞书 Secret/Gitee Token/Relay Token 一律使用 `InputState::masked(true)` + `.mask_toggle()`；删除等破坏性操作采用两步确认；所有异步失败均通过 `inline_banner` 显式反馈 |
| 全局搜索与辅助窗 | [dialogs.rs](../../apps/desktop/src/views/shell/dialogs.rs) · [auxiliary.rs](../../apps/desktop/src/views/shell/auxiliary.rs) | `GlobalSearchDialog`、`QuickBarWindow`、`TrayPopoverWindow` 自动聚焦并支持完整 `↑`/`↓`/`Enter`/`Esc` 键盘流；所有表单弹窗支持 `Enter` 提交与可滚动主体 |

## 共享原语复用规范（`ui_kit.rs`）

- **弹窗壳体**：所有模态弹窗一律复用 `modal_dialog_shell_with_header_action`（统一 `tokens.radius.panel`、`1px` 描边、顶部标题栏与右上角 `X` 关闭按钮、可选底部操作栏）。禁止在各视图手写独立圆角卡片弹窗。
- **状态提示条**：错误、警告、成功、信息反馈一律复用 `inline_banner(..., InlineBannerTone::*, &tokens)`，保证 WCAG AA 文本对比度与统一内边距。
- **复选框行**：统一复用 `checkbox_row`，严禁使用 ASCII 字符串 `"[✓]"` / `"[ ]"` 充当复选框。
- **图标尺寸**：所有图标统一通过 `icon(LucideIcon::*, IconSize::{Xs,Sm,Md,Lg}, color)` 渲染，严禁调用裸 `lucide()` 或混用不一致字号。
- **Diff 命名约定**：任务级 Diff 区分「基准 → 当前」与交付方向「源分支 → 目标分支」；无变更时显示空状态引导，截断或二进制文件显示清晰提示条。
