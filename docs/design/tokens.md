# 设计变量与样式架构

[导航](README.md) · [tokens.rs](../../apps/desktop/src/theme/tokens.rs) · [gpui_bridge.rs](../../apps/desktop/src/theme/gpui_bridge.rs) · [ui_kit.rs](../../apps/desktop/src/theme/ui_kit.rs) · [色彩](colors.md)

## Rust + GPUI 样式架构

桌面端不再维护外部 CSS 文件；所有视觉变量与共享原语集中于 `apps/desktop/src/theme/`（纯 Rust Token 在 `--no-default-features` 下同样可编译与单测）：

| 模块 | 职责 |
| --- | --- |
| [tokens.rs](../../apps/desktop/src/theme/tokens.rs) | `MangosteenThemeTokens`：Plum Light / Dark 5 层 Surface、5 语义状态色组（`StatusColorTokens`）、6 级圆角阶梯（`RadiusScale`）、阴影层级（`ElevationTokens`）、字号/布局/动效常量、WCAG 对比度计算器 |
| [gpui_bridge.rs](../../apps/desktop/src/theme/gpui_bridge.rs) | 将 `MangosteenThemeTokens` 映射为 `gpui_kit::component::Theme`，实时同步 `System` / `Light` / `Dark` 与 `MotionPreference` |
| [ui_kit.rs](../../apps/desktop/src/theme/ui_kit.rs) | 统一共享原语：`modal_dialog_shell_with_header_action`、`inline_banner`、`checkbox_row`、`native_icon_button`、`segmented_control`、`status_pill`、`kbd_chip`、`empty_state`、`section_header`、`icon`（`IconSize::{Xs,Sm,Md,Lg}`） |
| [vendor_icons.rs](../../apps/desktop/src/theme/vendor_icons.rs) | Codex / Claude / Gemini / Antigravity / 编辑器单色 SVG 图标，按明暗主题自动切换 Ink（`#18181b` / `#f4f4f5`） |

## 5 层 Surface 与阴影层级

| Token (`MangosteenColorPalette`) | Plum Light | Plum Dark | 用途 |
| --- | --- | --- | --- |
| `surface_navigator` | `#f3f2f5` | `#0c0c0f` | 外框画布、桌面左栏（macOS 自动叠加 `surface_navigator_vibrant` 毛玻璃） |
| `surface_sunken` | `#f5f5f7` | `#101014` | 代码块、表头、Diff 文件树、凹陷日志/终端区、分段轨道 |
| `surface_paper` | `#ffffff` | `#141418` | Joined Paper Card 主舞台、右侧检查器、设置画布 |
| `surface_raised` | `#ffffff` | `#1b1b21` | Composer 浮起卡片、分组表单卡片、审批选项行 |
| `surface_floating` | `#ffffff` | `#222229` | 弹窗、菜单、Popover、QuickBar、GlobalSearch、通知 Toast |

阴影层级由 [`ElevationTokens`](../../apps/desktop/src/theme/tokens.rs) 统一定义：
- **Light**：`1px` `border` 描边配合柔和环境阴影（`card_subtle` / `paper_card` / `composer_card` / `floating` / `segment_pill`）。
- **Dark**：所有抬升层级（`card_subtle` / `paper_card` / `composer_card` / `floating` / `segment_pill`）均强制包含 **顶部 `1px` `inset` 高光边**，由 `design_tokens_radius_and_elevation_invariants` 单测守卫。

## 同心圆角阶梯（`RadiusScale::MANGOSTEEN`）

严禁在 `views/`、`ui_kit.rs` 或弹窗中手写散装像素圆角（如 `px(4.5)`、`px(8.5)`、`px(10.0)`），统一取自 `tokens.radius`：

| Token | 数值 | 用途 |
| --- | ---: | --- |
| `radius.xs` | `4px` | 复选框、行内微标签、微型角标 |
| `radius.sm` | `6px` | 分段控件内胶囊、紧凑芯片、`kbd_chip` |
| `radius.control` | `8px` | 标准按钮、输入框、列表行、分段轨道、Banner |
| `radius.card` | `10px` | Composer 卡片、审批选项行、内嵌子卡片 |
| `radius.panel` | `12px` | Joined Paper Card、模态弹窗、Popover、Settings 分组卡、Toast |
| `radius.pill` | `9999px` | 全圆角胶囊按钮与状态药丸 |

## 状态色对比度规则（WCAG AA）

每个状态色组（`info` / `success` / `warning` / `danger`）提供 5 个语义槽：
- `raw`：仅用于状态圆点、图标与细边框（`>= 3.0:1`）。
- `text`：所有状态文字、错误文案与链接的唯一合法前景色（`>= 4.5:1`）。**严禁将 `theme.danger` 或 `raw` 直接用作 `.text_color(...)`**，必须使用 `p.danger.text.to_hsla()` 或 `inline_banner(..., InlineBannerTone::Danger, ...)`。
- `soft`：浅底徽章、Banner 背景与 Diff 增删行底色。
- `solid` / `on_solid`：高强调实心药丸背景及其前景色（`>= 4.5:1`）。

## 品牌色与中性交互底色隔离不变量

- `brand` / `brand_soft` / `focus_ring` 专用于山竹紫品牌标识、焦点环与选中左指示条。
- `accent`（悬停底色）、`active_tint`（按下/选中底色）与 `gpui_bridge` 中的 `theme.colors.list_active` **始终保持低彩度中性灰，严禁映射到品牌紫**。该不变量由 [`desktop_design_system_guards.rs`](../../apps/desktop/tests/desktop_design_system_guards.rs) 持续守卫。

## 静态守卫检查清单

修改主题或视图后，必须通过：
```sh
cargo test -p mgs-desktop --no-default-features --test desktop_design_system_guards
```
守卫自动拦截：`.cursor_pointer()`、`.xsmall()`、裸 `lucide()`、`theme/tokens.rs` 之外的 `rgba(0x...)`/`rgb(0x...)`/`hsla(...)`、错误前景色 `.text_color(theme.danger)`、ASCII 假复选框 `"[✓]"` / `"[ ]"`、越界字号字面量以及视图中订阅 `subscribe_ui_changes()`。
