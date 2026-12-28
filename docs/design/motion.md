# 动效文法、键盘栈与连续性

[导航](README.md) · [shell.css](../../src/web/styles/shell.css) · [useChatScroll](../../src/web/hooks/useChatScroll.ts) · [键盘无障碍测试](../../tests/web/a11y_keyboard_browser.test.ts)

## 动效分层与 0ms 高频响应

只对 `transform` 与 `opacity` 做合成层动画，严禁对高度/宽度做会引发滚屏抖动的过渡（例如 `WorkLog` 展开、`SelectionIsland` 显现均不做高度动画）：

| 交互类别 | 时长策略 | 代表场景 |
| --- | --- | --- |
| 高频与键盘操作 | **0ms 瞬时响应** | `⌘B`、`⌘.`、`⌘K`、任务切换、菜单 hover 进入、桌面原位焦点切换 |
| 面板与抽屉开合 | `220ms`（`--mangosteen-panel-reveal` + `--ease-drawer-enter`） | 桌面/平板侧栏与 Inspector 展开（宽度拖拽本身零过渡，松手不追赶指针） |
| 移动端视差与 Snap Sheet | 纯 GPU `transform` + `vaul` 物理阻尼 | 移动端页面推入与 `60dvh` / `92dvh` 抽屉吸附 |
| 桌面审批原位变身 | 短交叉淡化 + `rAF` 高度补偿 | 保持消息流底部滚动锚点稳定，不发生视觉跳跃 |

## 键盘栈、`DismissibleLayer` 与双 Esc 防误中断

全站键盘与浮层关闭遵循确定性优先级栈，避免按一次 `Esc` 同时关掉多层浮层或误杀运行中的 Agent：

1. **`DismissibleLayer` 优先级栈**（`src/web/lib/dismissibleLayer.ts`）：按层高与注册顺序逐层消费 `Escape`（Tooltip/Popover → `SelectionIsland` → 全屏 Overlay / 模态弹窗 / 抽屉），每次按键只关闭最顶层并把焦点还原到触发元素。
2. **运行中双 Esc 防误中断**（`src/web/lib/escapeInterrupt.ts`）：当无顶层浮层且当前任务正在执行时，首次按 `Escape` 仅弹出二次确认提示（不立即终止进程），短时间窗口内再次按 `Escape` 才发送中断信号。
3. **快捷键速查表**（`ShortcutCheatSheet`）：在非输入焦点按 `?` 或任意位置按 **`⌘⇧/`**（`⌘?`）打开速查表；**`⌘/` 保留给模型与推理强度切换**（`ComposerModelEffortPicker`），不冲突覆盖。

## 在变化期间保留阅读位置

- **流式输出**：位于底部时自动跟随，用户上翻阅读历史后立即暂停跟随并给出回到底部入口；正文输出结束切换 `text-wrap: pretty` 时核对当前段落不漂移。
- **切换任务与恢复**：切回旧任务恢复阅读滚动状态；后台切回前台由 WS 心跳与缓存追平自动同步，不强行重置滚动位置。

## 减少动态效果（`prefers-reduced-motion: reduce`）

- CSS 在各自所属模块中将 `--mangosteen-panel-duration` 归零，并停用 `.turn-jump-target`、`.mgs-stream-cursor`、`.ws-skeleton`、`.discuss-typing-dot`、`.selection-island` 等循环或入场动画（由 [theme_contrast.test.ts](../../tests/web/theme_contrast.test.ts) 验证层叠顺序）。
- JavaScript 滚动逻辑（[useChatScroll](../../src/web/hooks/useChatScroll.ts)）同步尊重该偏好，焦点恢复与最终状态不得依赖 `transitionend`/`animationend`。
