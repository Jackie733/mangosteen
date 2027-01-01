# 动效文法、键盘栈与 120Hz 连续性

[导航](README.md) · [tokens.rs](../../apps/desktop/src/theme/tokens.rs) · [app.rs](../../apps/desktop/src/views/shell/app.rs) · [desktop_design_system_guards.rs](../../apps/desktop/tests/desktop_design_system_guards.rs)

## 动效分层与 0ms 高频响应

GPUI 桌面端遵循 `tokens.motion` 时长契约，高频交互坚持 **0ms 瞬时响应**，杜绝帧级宽/高动画导致的 Markdown 与 Diff 布局抖动：

| 交互类别 | 时长策略 | 代表场景 |
| --- | --- | --- |
| 高频导航与面板切换 | **0ms 瞬时响应**（`instant_ms = 0`） | `⌘B` 折叠侧栏、`⌘.` 折叠检查器、`⌘1–5` 切换检查器页签、`⌘K` 全局搜索、任务切换、WorkLog 展开 |
| 拖拽分割线 | **零滞后实时跟随** | 侧栏与右栏 `h_resizable` 拖拽（仅在松手 `on_resize` 落盘持久化宽度，拖拽中零 IO） |
| 通知 Toast | 自动回收（5s）+ 手动关闭 | 跨任务告警与深链提示，固定渲染于浮层最顶层且不触发布局跳动 |

## 确定性键盘栈与快捷键无冲突契约

全站键盘事件在 [`MangosteenDesktopApp`](../../apps/desktop/src/views/shell/app.rs) 根部通过确定性优先级消费，避免一次 `Esc` 关闭多层或弹窗打开时误触后台快捷键：

1. **`Escape` 优先级栈（每次只关闭最顶层）**：
   - 若正在执行不可中断的设备供应任务（`AddDeviceDialog::is_running()`），阻止误关弹窗；
   - 否则优先关闭最顶层 Shell 模态弹窗（`GlobalSearch` / `AddDevice` / `EditDevice` / `MobileExport` / `ShortcutCheatSheet`）；
   - 其次关闭 `RightInspectorPanel` 根层浮层（交付/合并/回退弹窗或全屏沙盒预览）；
   - 再次关闭窄屏右侧 Overlay Drawer；
   - 子组件（标题编辑、行内批注、审批卡、设置页、自动化页、QuickBar、TrayPopover）在自身聚焦时先消费 `Esc`。
2. **模态锁护栏**：当任意 Shell 模态弹窗或 `RightInspectorPanel` 交付弹窗打开时，屏蔽后台导航快捷键（`⌘N` / `⌘,` / `⌘B` / `⌘.` / `⌘1–5`），并调用 `cx.stop_propagation()`。
3. **快捷键零冲突**：
   - **`⌘⇧/`**（Windows/Linux 为 `Ctrl+Shift+/`）打开/关闭快捷键速查表，不再占用 `⌘/`（保留给文本注释或编辑器场景）。
   - 审批卡 `1–9` 快捷选单仅在非文本输入焦点时生效，不劫持输入框打字。
   - PTY 终端在 macOS 下拦截 `Cmd+*` 系统快捷键，防止误发送控制字符到远端 Shell。

## 120Hz 流式隔离与滚动连续性

- **领域通道隔离**：[`DesktopAppController`](../../apps/desktop/src/state/controller.rs) 将状态广播拆分为 `nav_watch`、`workspace_watch`、`stream`、`elicitation` 四条独立通道；本地草稿保存、上次选择模型等纯本地变更不唤醒壳体与侧栏重绘。该不变量由 `stream_delta_flushes_do_not_wake_nav_or_workspace_channels` 单测永久守卫。
- **滚动锚点保持**：流式输出时位于底部自动跟随，用户上翻阅读历史立即暂停跟随并显示单一「回到底部」入口；展开历史 `WorkLog` 时调用 `remeasure_items` 避免列表高度错位。
- **减少动态效果（`MotionPreference::Reduced`）**：在「设置 → 外观」支持一键切换并持久化到 `DesktopConfig`，实时同步至 `gpui-kit` 主题动效策略。
