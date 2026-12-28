# 色彩与主题系统

[导航](README.md) · [themeRoles.ts](../../src/web/lib/themeRoles.ts) · [theme.ts](../../src/web/lib/theme.ts) · [对比度单测](../../tests/web/theme_contrast.test.ts)

## 主题范围：Plum Light & Plum Dark

工作台保留山竹紫（Plum）品牌基因，当前仅提供 **Plum Light** 与 **Plum Dark** 两套主题（支持 `system` 跟随系统，不维护 Slate 主题）。

全部文本、控件边框、品牌色与 4 组状态色均由 [themeRoles.ts](../../src/web/lib/themeRoles.ts) 的 **OKLab 二分对比度求解器**计算得出，并由 [theme_contrast.test.ts](../../tests/web/theme_contrast.test.ts) 在 5 层 Surface ×（默认 / hover / selected）共 15 种最差叠加底色上强制校验 WCAG AA：

- **正文与辅助文字**（`--text-primary`、`--text-secondary`、`--text-tertiary`）：在全部 15 种叠加底色上 `>= 4.5:1`（求解目标 `4.6:1` 留出 8-bit 量化余量）。
- **控件边框**（`--border-control`）：在全部 5 层 Surface 上 `>= 3.0:1`。
- **品牌色**（Light `#7a2264` / Dark `#df86cc`）：文字与 `--brand-soft` 叠加均 `>= 4.5:1`，按钮前景色 `--brand-foreground` 对比度 `>= 4.5:1`。
- **暗色材质反转**：Plum Dark 严格遵守 `elevation = lightness`（`navigator #0c0c0f < sunken #101014 < paper #141418 < raised #1b1b21 < floating #222229`），搭配 `--elev-1..3` 顶部微高光区分层深。

## 色彩按用途选择

| 用途 | 推荐入口 | 组合示例 |
| --- | --- | --- |
| 外框画布与导航 | `bg-[var(--surface-navigator)]` | 桌面左栏、平板 `56px` Icon Rail、桌面外底布 |
| 主内容纸卡 | `bg-[var(--surface-paper)]`、`text-foreground` | Joined Paper Card、对话流、Inspector 主体 |
| 抬升交互面 | `bg-[var(--surface-raised)]` | Composer 卡片、移动端分组卡片 |
| 凹陷容器 | `bg-[var(--surface-sunken)]` | 代码块、表头、Diff 文件列表、日志区 |
| 浮层容器 | `bg-[var(--surface-floating)]`、`shadow-elev-3` | Popover、`SelectionIsland`、平板滑出抽屉 |
| 次级与弱化文字 | `text-[var(--text-secondary)]`、`text-[var(--text-tertiary)]` | 副标题、时间戳、元数据 |
| 品牌选中与链接 | `text-brand`、`bg-brand-soft` | 选中高亮、正文链接、焦点环 `ring-ring` |
| 中性悬停（coss） | `bg-accent`（即 `--coss-accent`） | 菜单项、按钮、列表悬停，**严禁染紫** |

## 四组状态角色

[tokens.css](../../src/web/styles/tokens.css) 统一提供 `info`、`success`、`warning`、`danger` 四组状态角色，每组包含五个子变量：

- `--status-*-raw`：指示点与细边框（相对 5 层 Surface `>= 3.0:1`）。
- `--status-*-text`：状态文字（相对自身 `-soft` 底色与全部 15 种交互底色 `>= 4.5:1`）。
- `--status-*-soft`：徽章、Diff 增删行、Callout 柔和底色。
- `--status-*-solid` / `--status-*-on-solid`：实心状态药丸及文字（`>= 4.5:1`）。

优先复用 [Badge](../../src/web/components/ui/badge.tsx) 与 [Button](../../src/web/components/ui/button.tsx) 的语义变体；禁止仅靠红绿颜色表达通过/失败，必须附带明确状态文案。

## 浏览器顶栏与无白闪同步

[index.html](../../src/web/index.html) 使用单个 `<meta id="mgs-theme-color" name="theme-color">` 与 `<head>` pre-paint 脚本在首帧渲染前写入 `data-theme` 与 `theme-color`（Light `#ffffff` / Dark `#141418`，与 `--surface-paper` 一致），彻底消除深色模式冷启动白闪与移动端状态栏色差。运行时切换由 [theme.ts](../../src/web/lib/theme.ts) 的 `applyResolvedThemeToDom` 同步维护，并由 [theme_contrast.test.ts](../../tests/web/theme_contrast.test.ts) 与 [theme_browser.test.ts](../../tests/web/theme_browser.test.ts) 共同验证。
