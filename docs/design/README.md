# Mangosteen 界面设计指南

这份指南面向修改和审查原生桌面端（**Rust + GPUI**，[`apps/desktop`](../../apps/desktop)）与 iOS 端（SwiftUI，[`apps/ios`](../../apps/ios)）的人与 Coding Agent。产品流程与领域边界见 [架构与产品设计](../DESIGN.md)。

桌面端设计系统的唯一真相源位于 Rust 模块：
- 色彩、5 层 Surface、圆角、阴影、排版、布局与动效 Token：[tokens.rs](../../apps/desktop/src/theme/tokens.rs)
- `gpui-kit` 主题桥接：[gpui_bridge.rs](../../apps/desktop/src/theme/gpui_bridge.rs)
- 共享设计原语（按钮、分段控件、弹窗壳、Banner、复选框、审批卡等）：[ui_kit.rs](../../apps/desktop/src/theme/ui_kit.rs)
- 厂商 SVG 单色图标与主题 Ink：[vendor_icons.rs](../../apps/desktop/src/theme/vendor_icons.rs)
- 静态与行为设计系统守卫：[desktop_design_system_guards.rs](../../apps/desktop/tests/desktop_design_system_guards.rs)

## 按任务查阅

| 要改什么 | 先看 | 在哪里验收 |
| --- | --- | --- |
| 新页面、壳体布局、Joined Paper Card 与窄窗抽屉 | [设计原则](principles.md) · [布局](layout.md) | `resolve_narrow_panel_mode` 与 `CenterStage >= 420px` 守卫 |
| 5 层 Surface、圆角阶梯、阴影与 OKLab 对比度 | [设计变量](tokens.md) · [色彩](colors.md) | `cargo test -p mgs-desktop --no-default-features` |
| 字号、阅读流、代码、等宽数字 | [排版](typography.md) · [设计变量](tokens.md) | 对话、计划与 `WorkLog` 并排检查 |
| 侧栏任务行、顶栏、审批、Diff、终端与弹窗 | [间距](spacing.md) · [组件](components.md) | One Content Edge、键盘遍历、`ui_kit` 统一壳体 |
| 状态色、主题、图标按钮与原生 Tooltip | [色彩](colors.md) · [图标](iconography.md) | Plum 浅/深主题、`StatusColorTokens.text` WCAG AA 对比度 |
| 动效文法、键盘栈、120Hz 通道隔离与滚动锚点 | [动效](motion.md) · [布局](layout.md) | `desktop_design_system_guards.rs`（`0ms` 瞬时切换 + 60Hz 隔离） |
| PR 审查、视觉与交互自检 | [验收清单](review-checklist.md) | `cargo fmt` + `clippy -D warnings`（含 `--no-default-features`）+ 完整测试 |

## 如何使用这套规范

1. 先写一句用户要完成的事。例如「在窄屏下展开右侧 Diff 检查器，并在不丢失阅读位置的前提下添加行内批注」。
2. 沿表格定位相关主题与现有原语，优先复用 [`tokens.rs`](../../apps/desktop/src/theme/tokens.rs) 的语义 Token 与 [`ui_kit.rs`](../../apps/desktop/src/theme/ui_kit.rs) 基础组件，严禁手写裸色值或散装弹窗壳。
3. 将可量化约束固化为无头 Rust 单测与静态守卫（[`desktop_design_system_guards.rs`](../../apps/desktop/tests/desktop_design_system_guards.rs)），包括：禁止 `.cursor_pointer()` / `.xsmall()` / 裸 `lucide()` / `views/` 中硬编码 `rgba`/`hsla` / 非法 `text_color(theme.danger)` / ASCII `"[✓]"` 复选框 / 订阅 `subscribe_ui_changes()`。
4. 可复用的设计决策同步更新到对应文档页；一次性尺寸例外留在所属组件附近并注释原因。

## 实现边界

- **主题范围**：仅维护 **Plum Light** 与 **Plum Dark** 两套经 WCAG AA 校验的主题，支持 `Light` / `Dark` / `System`（实时跟随操作系统外观变化）并持久化到 `DesktopConfig`。
- **视觉语言**：**Apple Studio Paper + Plum** 工艺风格——左侧通透导航画布（macOS 启用 `WindowBackgroundAppearance::Blurred`）与右侧 `12px` 连续纸卡（Joined Paper Card），中性悬停/选中底色 + 品牌紫（`#6c3082` / `#c084fc`）克制点缀。
- **原生 WebView 安全边界**：`SandboxPreviewView`（`gpui-webview`）严格惰性挂载（启动时 0 个 WebView），任何折叠、切页签、打开弹窗或通知 Toast 必须同步调用 `RightInspectorPanel::set_panel_visible(false, cx)`。
- **120Hz 流式隔离**：主壳体与侧栏只订阅 `nav_watch` / `workspace_watch`，绝不响应 60Hz `stream` delta；视图模型保持纯 Rust，在 `--no-default-features` 下全量可测。

排版方法参考 [Cuvii《字体排版》](https://cuvii.dev/notes/zh/typography/)；壳体几何、材质层级与安静执行流结合 Mangosteen 异步 Git Worktree 工程控制平面需求演进而来。
