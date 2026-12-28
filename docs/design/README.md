# Mangosteen 界面设计指南

这份指南面向修改和审查 Web 工作台（桌面 / 平板 / 移动 PWA）的人与 Coding Agent。产品流程与领域边界见 [架构与产品设计](../DESIGN.md)。当前分支的样式入口为 [styles.css](../../src/web/styles.css)（拆分于 `src/web/styles/{tokens,base,shell,markdown,diff}.css`），色彩与层级真相源见 [themeRoles.ts](../../src/web/lib/themeRoles.ts)，基础原语见 [基础组件](../../src/web/components/ui)。

## 按任务查阅

| 要改什么 | 先看 | 在哪里验收 |
| --- | --- | --- |
| 新页面、跨端三档壳体、分栏与抽屉 | [设计原则](principles.md) · [布局](layout.md) | 确认 `compact`/`medium`/`expanded` 三档退路与主内容最小宽度 |
| 5 层 Surface、阴影、Z-Index 阶梯 | [设计变量](tokens.md) · [色彩](colors.md) | `theme_contrast.test.ts` + `z_index_guard.test.ts` |
| 字号、阅读流、代码、等宽数字 | [排版](typography.md) · [设计变量](tokens.md) | 对话、计划与 `WorkLog` 并排检查 |
| 任务行、顶栏、审批、Diff、划词浮岛 | [间距](spacing.md) · [组件](components.md) | One Content Edge、键盘遍历、长名称与零重绘 |
| 状态色、主题、图标按钮与触控常显 | [色彩](colors.md) · [图标](iconography.md) | Plum 浅/深主题、`.touch-visible`、无颜色时的文字语义 |
| 动效文法、键盘栈、双 Esc 与滚动锚点 | [动效](motion.md) · [布局](layout.md) | `prefers-reduced-motion`、`DismissibleLayer`、`a11y_keyboard_browser.test.ts` |
| PR 审查、截图对照、平板/PWA/飞书自检 | [验收清单](review-checklist.md) | 运行对应单测与 Chromium 套件，记录实际结果与未测范围 |

## 如何使用这套规范

1. 先写一句用户要完成的事。例如“在平板竖屏查看 Diff 时，仍能看清对话并一键全屏审查”。
2. 沿表格定位相关主题与现有组件，优先复用已定义的 Surface / Elevation / Z-Index 变量和基础组件。
3. 将可量化约束固化为单测或浏览器测试（对比度、Z-Index 阶梯、流式重绘隔离、键盘与断点），视觉细节保留给并排截图对照。
4. 可复用的设计决策同步更新到对应文档页；一次性尺寸例外留在所属组件附近。

## 实现边界

- **主题范围**：当前仅维护 **Plum Light** 与 **Plum Dark** 两套经 OKLab WCAG AA 校验的主题（不维护 Slate 主题）。
- **PWA 通知**：首期采用 Service Worker 通知、App Badge（`isSecureContext` 守卫）与飞书通道，不包含服务端 VAPID Web Push。
- **阅读样式**：`<MarkdownContent reading ... />` 已随主干落地，正文与计划统一使用 `--fs-reading` 阅读测度。

排版方法参考 [Cuvii《字体排版》](https://cuvii.dev/notes/zh/typography/)；壳体几何、材质层级与安静执行流结合 Mangosteen 异步 Git Worktree 工程控制平面需求演进而来。
