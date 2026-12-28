# 设计变量与样式架构

[导航](README.md) · [tokens.css](../../src/web/styles/tokens.css) · [themeRoles.ts](../../src/web/lib/themeRoles.ts) · [色彩](colors.md)

## 模块化样式结构

[styles.css](../../src/web/styles.css) 按职责拆分为五个样式模块，由 Tailwind v4（`@tailwindcss/node`）直接解析编译：

| 模块 | 职责 |
| --- | --- |
| [tokens.css](../../src/web/styles/tokens.css) | `@theme inline` 映射、Plum 浅/深 5 层 Surface、4 级 Elevation、语义 Z-Index 阶梯、状态/间距/字号变量 |
| [base.css](../../src/web/styles/base.css) | Reset、`.touch-visible` 触控常显、轻量骨架/Toast 动画与 macOS 桌面 WebView 细节 |
| [shell.css](../../src/web/styles/shell.css) | 三档响应壳体（Desktop/Tablet/Mobile）、Joined Paper Card、可拖拽侧栏、Runs 时间轴、Turn Rail、移动端锁滚与 `16px` 防缩放 |
| [markdown.css](../../src/web/styles/markdown.css) | 阅读测度（`--fs-reading`、`40ic`）、标题层级、代码高亮、Callout、表格与行内文件引用 |
| [diff.css](../../src/web/styles/diff.css) | TaskDiffView 统一/分栏布局、Expanded `68cqw` 右栏上限、全屏渐隐遮罩、Diff+Terminal 分割柄与 `SelectionIsland` |

## 5 层 Surface 与 4 级 Elevation

| 变量 | Plum Light | Plum Dark | 用途 |
| --- | --- | --- | --- |
| `--surface-navigator` | `#f3f2f5` | `#0c0c0f` | 外框画布、桌面左栏、平板 `56px` Icon Rail |
| `--surface-sunken` | `#f5f5f7` | `#101014` | 代码块、表头、Diff 文件树、凹陷日志区 |
| `--surface-paper` | `#ffffff` | `#141418` | Joined Paper Card 主舞台、Inspector、`#mgs-theme-color` |
| `--surface-raised` | `#ffffff` | `#1b1b21` | Composer 卡片、移动端分组卡片（暗色抬升变亮） |
| `--surface-floating` | `#ffffff` | `#222229` | Popover、菜单、`SelectionIsland`、平板滑出抽屉 |

四级阴影（`--elev-0` 至 `--elev-3`，Tailwind 工具类 `shadow-elev-0`..`shadow-elev-3`）：
- **Light**：1px `--border` 描边配合逐级柔和环境阴影。
- **Dark**：`--elev-1` 至 `--elev-3` 均带 **`inset 0 1px 0 rgba(255, 255, 255, 0.05)` 顶部微高光**，模拟顶光下的材质层级。

## 语义 Z-Index 阶梯（静态测试永久守卫）

严禁在 `src/web/` 中编写裸魔法高 `z-index`（`>= 100`，如 `z-[100]`、`z-[999]`、`z-[9999]`）。所有跨层浮层统一遵循 [tokens.css](../../src/web/styles/tokens.css) 与 [themeRoles.ts](../../src/web/lib/themeRoles.ts) 定义的 9 级语义阶梯，并由 [z_index_guard.test.ts](../../tests/web/z_index_guard.test.ts) 在 `bun run test:fast` 中永久强制校验：

| 变量 | 数值 | 用途 |
| --- | ---: | --- |
| `--z-base` | `0` | 常规文档流 |
| `--z-panel` | `10` | 面板内拖拽柄（如 `.right-panel-resizer`）、局部贴层 |
| `--z-sticky` | `20` | 吸顶条、全屏顶缘渐隐遮罩、移动端 Portal FAB |
| `--z-rail` | `30` | 左栏拖拽柄、窄屏右栏覆盖层 |
| `--z-drawer` | `40` | 平板滑出抽屉、Overlay Inspector、`vaul` 常规 `SnapSheet` |
| `--z-popover` | `50` | `TaskControlPopover`、`SelectionIsland`、常规菜单与 Tooltip |
| `--z-dialog` | `60` | 模态对话框与 `layer="dialog"` 审批/确认 `SnapSheet` |
| `--z-fullscreen` | `70` | `FullscreenArtifactOverlay`、全幅视图内嵌 `<Select>` 浮层 |
| `--z-toast` | `80` | 全局 `Toast` 视口（项内按 `calc(var(--z-toast) - var(--toast-index))` 排序）、Skip-to-Content 焦点链接、全屏内模型选择器 |

## 品牌色与 coss `--color-accent` 隔离不变量

- `--brand`（`text-brand` / `bg-brand-soft` / `ring-ring`）专用于山竹紫品牌标识、选中强调与焦点环。
- `--color-accent`（`bg-accent`）映射到 `--coss-accent`（浅色 `rgba(24, 24, 27, 0.055)`、深色 `rgba(255, 255, 255, 0.06)`），**始终保持低彩度中性悬停底色，严禁映射到品牌紫**，该不变量由 [theme_contrast.test.ts](../../tests/web/theme_contrast.test.ts) 自动化断言。

## 新增样式规则

1. 优先复用现有语义变量与 [基础组件](../../src/web/components/ui)，避免新增零散一次性变量。
2. 静态写出完整 Tailwind 类名，便于 [web_assets.ts](../../src/server/web_assets.ts) 扫描产物。
3. 修改颜色、Surface 或 Z-Index 后，运行 `bun test tests/web/theme_contrast.test.ts tests/web/z_index_guard.test.ts` 验证对比度、层级与 Tailwind v4 构建。
